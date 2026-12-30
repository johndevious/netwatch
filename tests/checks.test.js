'use strict';

// The checkers are the product's actual job, and the API suite runs in demo mode, so nothing
// above exercises them. These tests drive Monitor in live mode against loopback targets: a
// throwaway net listener, a local http server, and a fake `ping` on PATH. No dependencies, no
// real network, and network.json is never read or written here.

const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { afterEach, describe, test } = require('node:test');

const { Monitor, parsePingOutput, tlsDaysLeft } = require('../lib/monitor');
const { snmpWalk } = require('../lib/snmp');
const { ber, berOid, unsignedBytes, fakeAgent, getResponse, nextInTable, closeAgents } = require('./fake-snmp');

const TIMEOUT_MS = 200;
// httpCheck uses the global agent, whose keep-alive sockets would otherwise hold the test's
// own servers open at close().
http.globalAgent.keepAlive = false;

function monitorFor(nodes, settings = {}, env = {}) {
  return new Monitor(
    { title: 'Checks', mode: 'live', pollMs: 5000, timeoutMs: TIMEOUT_MS, ...settings, nodes },
    null,
    env,
  );
}

// One host, so a test only has to name the runtime it asserts on.
async function runCheck(check, settings, env) {
  const monitor = monitorFor([{ id: 'target', name: 'target', kind: 'server', check }], settings, env);
  const runtime = monitor.runtimes.get('target');
  await monitor.run(runtime);
  return { monitor, runtime };
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

const opened = [];
function track(server) {
  opened.push(server);
  return server;
}

async function httpTarget(handler) {
  const server = track(http.createServer(handler));
  const port = await listen(server);
  return { port, url: `http://127.0.0.1:${port}/` };
}

afterEach(async () => {
  for (const server of opened.splice(0)) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }
  closeAgents();
});

describe('tcp checks', () => {
  test('reports a listening port as online, with a latency', async () => {
    const server = track(net.createServer((socket) => socket.destroy()));
    const port = await listen(server);

    const { runtime } = await runCheck({ type: 'tcp', host: '127.0.0.1', port });

    assert.equal(runtime.status, 'online');
    assert.equal(runtime.error, null);
    assert.equal(typeof runtime.latency, 'number');
    assert.ok(runtime.latency >= 0 && runtime.latency < TIMEOUT_MS, `latency ${runtime.latency}`);
    assert.equal(runtime.checks, 1);
    assert.equal(runtime.fails, 0);
  });

  test('reports a closed port as offline without waiting for the timeout', async () => {
    const port = await freePort();

    const { monitor, runtime } = await runCheck({ type: 'tcp', host: '127.0.0.1', port });

    assert.equal(runtime.status, 'offline');
    assert.equal(runtime.error, 'connection refused');
    assert.equal(runtime.latency, null);
    // Two attempts, but one failed check: the retry is not a second sample.
    assert.equal(runtime.checks, 1);
    assert.equal(runtime.fails, 1);
    assert.equal(monitor.events.filter((event) => event.type === 'down').length, 1);
  });
});

describe('http checks', () => {
  test('reports a 2xx response as online', async () => {
    const { url } = await httpTarget((req, res) => {
      res.writeHead(200);
      res.end('ok');
    });

    const { runtime } = await runCheck({ type: 'http', url });

    assert.equal(runtime.status, 'online');
    assert.equal(runtime.error, null);
    assert.equal(typeof runtime.latency, 'number');
  });

  test('reports a 5xx response as offline, naming the status', async () => {
    const { url } = await httpTarget((req, res) => {
      res.writeHead(503);
      res.end('down');
    });

    const { runtime } = await runCheck({ type: 'http', url });

    assert.equal(runtime.status, 'offline');
    assert.equal(runtime.error, 'HTTP 503');
  });

  test('builds the target from host, port and path', async () => {
    const { port } = await httpTarget((req, res) => {
      res.writeHead(req.url === '/health' ? 204 : 404);
      res.end();
    });

    const { runtime } = await runCheck({ type: 'http', host: '127.0.0.1', port, path: '/health' });

    assert.equal(runtime.status, 'online');
    assert.equal(runtime.error, null);
  });

  test('gives up at the timeout instead of hanging', async () => {
    const { url } = await httpTarget(() => {});
    const started = Date.now();

    const { runtime } = await runCheck({ type: 'http', url }, { timeoutMs: 120 });

    assert.equal(runtime.status, 'offline');
    assert.match(runtime.error, /timed out/);
    // Two attempts at 120 ms plus the retry gap, not an open-ended hang.
    assert.ok(Date.now() - started < 3000);
  });

  test('honours an expected status', async () => {
    const { url } = await httpTarget((req, res) => {
      res.writeHead(200);
      res.end('ok');
    });

    const matching = await runCheck({ type: 'http', url, expect: { status: 200 } });
    assert.equal(matching.runtime.status, 'online');

    const wrong = await runCheck({ type: 'http', url, expect: { status: 204 } });
    assert.equal(wrong.runtime.status, 'offline');
    assert.equal(wrong.runtime.error, 'HTTP 200, expected 204');
  });

  test('honours an expected body', async () => {
    // A 200 carrying a maintenance page is not a healthy service.
    const { url } = await httpTarget((req, res) => {
      res.writeHead(200);
      res.end('{"status":"ok"}');
    });

    const matching = await runCheck({ type: 'http', url, expect: { contains: '"status":"ok"' } });
    assert.equal(matching.runtime.status, 'online');
    assert.equal(typeof matching.runtime.latency, 'number');

    const wrong = await runCheck({ type: 'http', url, expect: { contains: 'unhealthy' } });
    assert.equal(wrong.runtime.status, 'offline');
    assert.equal(wrong.runtime.error, 'body does not contain "unhealthy"');
  });

  test('does not vouch for a body the cap cut off', async () => {
    const body = `${'x'.repeat(70000)}needle`;
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(body);
    });
    const port = await listen(server);
    try {
      const url = `http://127.0.0.1:${port}/`;
      const late = await runCheck({ type: 'http', url, expect: { contains: 'needle' } });
      assert.equal(late.runtime.status, 'offline');
      assert.match(late.runtime.error, /body does not contain/, 'past the cap is unknown, not absent');

      const early = await runCheck({ type: 'http', url, expect: { contains: 'xxxxxxxx' } });
      assert.equal(early.runtime.status, 'online', 'the part that was read is still checked');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('refuses a URL it cannot parse', async () => {
    const { runtime } = await runCheck({ type: 'http', url: 'not a url' });

    assert.equal(runtime.status, 'offline');
    assert.equal(runtime.error, 'invalid URL');
  });
});

// execFile resolves `ping` through PATH, so a script in a temp directory is the whole fake.
function pingDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'netwatch-ping-'));
}

function writePing(dir, script) {
  fs.writeFileSync(path.join(dir, 'ping'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

async function withPing(dir, body) {
  const saved = process.env.PATH;
  process.env.PATH = dir;
  try {
    return await body();
  } finally {
    process.env.PATH = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const REPLY = 'echo "64 bytes from 127.0.0.1: icmp_seq=0 ttl=64 time=12.3 ms"';
const posixPing = process.platform === 'win32' ? 'the fake ping needs a POSIX shell' : false;

describe('ping checks', { skip: posixPing }, () => {
  test('parses the latency from common reply formats', () => {
    assert.equal(parsePingOutput('64 bytes from 1.1.1.1: icmp_seq=0 ttl=64 time=0.045 ms'), 0.045);
    assert.equal(parsePingOutput('64 bytes from 1.1.1.1: icmp_seq=0 ttl=119 time<1 ms'), 1);
    assert.equal(parsePingOutput('PING 1.1.1.1: 56 data bytes'), null);
  });

  test('reports a reply carrying a TTL as online, with its latency', async () => {
    const dir = pingDir();
    writePing(dir, REPLY);

    await withPing(dir, async () => {
      const { runtime } = await runCheck({ type: 'ping', host: '127.0.0.1' });
      assert.equal(runtime.status, 'online');
      assert.equal(runtime.error, null);
      assert.equal(runtime.latency, 12.3);
    });
  });

  test('sends a single probe, with the timeout in whole seconds', async () => {
    const dir = pingDir();
    const argsFile = path.join(dir, 'args.txt');
    writePing(dir, `printf '%s' "$*" > "${argsFile}"\n${REPLY}`);

    await withPing(dir, async () => {
      await runCheck({ type: 'ping', host: '10.0.0.9' }, { timeoutMs: 2500 });
      const expected =
        process.platform === 'darwin' ? '-c 1 -W 2500 10.0.0.9' : '-c 1 -W 3 10.0.0.9';
      assert.equal(fs.readFileSync(argsFile, 'utf8'), expected);
    });
  });

  // Everything ping can say that is not an answer, and what the dashboard shows for it.
  const failures = [
    ['explains a missing cap_net_raw, the usual container failure', 'echo "ping: socket: Operation not permitted" >&2\nexit 2', 'ping needs cap_net_raw (try --cap-add=NET_RAW)'],
    ['maps an unknown host', 'echo "ping: Unknown host nope.invalid" >&2\nexit 2', 'host not found'],
    ['maps total packet loss to no reply', 'echo "1 packets transmitted, 0 received, 100.0% packet loss"\nexit 1', 'no reply'],
    // A reply always carries a TTL; anything else is not one, whatever its exit code.
    ['treats a reply without a TTL as no reply', 'echo "something odd"', 'something odd'],
    ['reports a missing ping binary', null, 'ping command not found'],
  ];

  for (const [name, script, error] of failures) {
    test(name, async () => {
      const dir = pingDir();
      if (script) writePing(dir, script);

      await withPing(dir, async () => {
        const { runtime } = await runCheck({ type: 'ping', host: '127.0.0.1' });
        assert.equal(runtime.status, 'offline');
        assert.equal(runtime.error, error);
      });
    });
  }
});

// The three scalars every check asks for, and the values the fake agent answers them with.
const SNMP_DESCR = '1.3.6.1.2.1.1.1.0';
const SNMP_UPTIME = '1.3.6.1.2.1.1.3.0';
const SNMP_NAME = '1.3.6.1.2.1.1.5.0';

const AGENT_VALUES = {
  [SNMP_DESCR]: ber(0x04, Buffer.from('Linux core-sw 6.1.0', 'utf8')),
  [SNMP_UPTIME]: ber(0x43, unsignedBytes(123456700)),
  [SNMP_NAME]: ber(0x04, Buffer.from('core-sw', 'utf8')),
};

describe('snmp checks', () => {
  test('reads sysUpTime, sysName and sysDescr from the agent', async () => {
    const agent = await fakeAgent((request) => getResponse(request, AGENT_VALUES));

    const { runtime } = await runCheck(
      { type: 'snmp', host: '127.0.0.1', port: agent.port },
      { timeoutMs: 1000 },
    );

    assert.equal(runtime.status, 'online');
    assert.equal(runtime.error, null);
    assert.equal(typeof runtime.latency, 'number');
    // TimeTicks are hundredths of a second; the dashboard shows seconds.
    assert.deepEqual(runtime.metrics, {
      sysUptime: 1234567,
      sysName: 'core-sw',
      sysDescr: 'Linux core-sw 6.1.0',
    });

    // It asked for exactly those three scalars, as v2c, with the default community.
    assert.deepEqual(agent.requests[0].oids, [SNMP_UPTIME, SNMP_NAME, SNMP_DESCR]);
    assert.equal(agent.requests[0].community, 'public');
    assert.equal(agent.requests[0].version, 1);
  });

  test('reads the extra OIDs a check names, with their labels', async () => {
    const extra = {
      temp: '1.3.6.1.2.1.99.1.1.1.4.1',
      load: '1.3.6.1.2.1.99.1.1.1.5.1',
      gone: '1.3.6.1.2.1.99.1.1.1.6.1',
    };
    const values = {
      ...AGENT_VALUES,
      [extra.temp]: ber(0x04, Buffer.from('42 C', 'utf8')),
      [extra.load]: ber(0x42, unsignedBytes(1234)),
    };
    const agent = await fakeAgent((request) => getResponse(request, values));

    const { runtime } = await runCheck(
      { type: 'snmp', host: '127.0.0.1', port: agent.port, oids: extra },
      { timeoutMs: 1000 },
    );

    assert.equal(runtime.status, 'online');
    assert.deepEqual(agent.requests[0].oids, [
      SNMP_UPTIME,
      SNMP_NAME,
      SNMP_DESCR,
      extra.temp,
      extra.load,
      extra.gone,
    ]);
    assert.deepEqual(runtime.metrics.extra, [
      { label: 'temp', oid: extra.temp, value: '42 C' },
      { label: 'load', oid: extra.load, value: '1234' },
      // An OID the agent does not have stays visible as missing, not as an empty line.
      { label: 'gone', oid: extra.gone, value: null },
    ]);
  });

  test('marks a host degraded and alerts when an extra OID is over its limit', async () => {
    const oid = '1.3.6.1.2.1.99.1.1.1.4.1';
    let reading = 72;
    const agent = await fakeAgent((request) =>
      getResponse(request, { ...AGENT_VALUES, [oid]: ber(0x02, Buffer.from([reading])) }),
    );
    const monitor = monitorFor(
      [
        {
          id: 'target',
          name: 'target',
          kind: 'server',
          check: {
            type: 'snmp',
            host: '127.0.0.1',
            port: agent.port,
            oids: { temp: { oid, above: 70 } },
          },
        },
      ],
      { timeoutMs: 1000, alerts: { webhook: 'http://127.0.0.1:1/x', degradedMs: 0 } },
    );
    const runtime = monitor.runtimes.get('target');
    const sent = [];
    monitor.alerts.notify = (alert) => sent.push(alert);

    await monitor.run(runtime);
    assert.equal(runtime.status, 'degraded');
    assert.ok(
      Number.isFinite(runtime.degradedSince),
      'an over-limit host keeps when its stretch began',
    );
    assert.deepEqual(runtime.metrics.extra, [
      { label: 'temp', oid, value: '72', above: 70, over: true },
    ]);
    monitor.flushAlerts();
    assert.equal(sent.length, 1, 'the over-limit sample raised no alert');
    assert.equal(sent[0].event, 'degraded');
    assert.equal(sent[0].message, 'target is over its limit: temp 72 > 70');

    // Exactly at the limit is not above it, and the next live sample ends the stretch.
    reading = 70;
    await monitor.run(runtime);
    assert.equal(runtime.status, 'online');
    assert.deepEqual(runtime.metrics.extra, [
      { label: 'temp', oid, value: '70', above: 70, over: false },
    ]);
    assert.equal(runtime.degradedAlerted, false);
    monitor.flushAlerts();
    assert.equal(sent.at(-1).event, 'recovered');
  });

  test('never crosses a limit with a value that is not a number', async () => {
    const oid = '1.3.6.1.2.1.99.1.1.1.4.1';
    const agent = await fakeAgent((request) =>
      getResponse(request, { ...AGENT_VALUES, [oid]: ber(0x04, Buffer.from('hot')) }),
    );

    const { runtime } = await runCheck({
      type: 'snmp',
      host: '127.0.0.1',
      port: agent.port,
      oids: { temp: { oid, above: 70 } },
    });

    assert.equal(runtime.status, 'online');
    assert.deepEqual(runtime.metrics.extra, [
      { label: 'temp', oid, value: 'hot', above: 70, over: false },
    ]);
  });

  test('sends the configured community and SNMP version', async () => {
    const agent = await fakeAgent((request) => getResponse(request, AGENT_VALUES));

    await runCheck(
      { type: 'snmp', host: '127.0.0.1', port: agent.port, community: 'netwatch', version: '1' },
      { timeoutMs: 1000 },
    );

    assert.equal(agent.requests[0].community, 'netwatch');
    assert.equal(agent.requests[0].version, 0, 'v1 is version 0 on the wire');
  });

  test('reports a non-zero error status from the agent', async () => {
    // errorStatus 2 is noSuchName: the agent answered, but not with a value.
    const agent = await fakeAgent((request) => getResponse(request, AGENT_VALUES, 2));

    const { runtime } = await runCheck(
      { type: 'snmp', host: '127.0.0.1', port: agent.port },
      { timeoutMs: 1000 },
    );

    assert.equal(runtime.status, 'offline');
    assert.equal(runtime.error, 'SNMP error status 2');
    assert.equal(runtime.metrics, null);
  });

  test('stays online when the agent answers noSuchObject', async () => {
    // A present reply with no values: the host answered, the objects simply do not exist.
    const agent = await fakeAgent((request) => getResponse(request, {}));

    const { runtime } = await runCheck(
      { type: 'snmp', host: '127.0.0.1', port: agent.port },
      { timeoutMs: 1000 },
    );

    assert.equal(runtime.status, 'online');
    assert.equal(runtime.error, null);
    assert.equal(typeof runtime.latency, 'number');
    assert.deepEqual(runtime.metrics, { sysUptime: null, sysName: null, sysDescr: null });
    // A check that succeeded is not retried.
    assert.equal(agent.requests.length, 1);
  });

  // A reply the client cannot read is a failure, not a pass with empty metrics.
  const badReplies = [
    [
      'a reply that is not an SNMP message',
      () => Buffer.from([0x68, 0x01, 0x00]),
      'bad SNMP response: not an SNMP message',
    ],
    [
      'a reply truncated mid-message',
      (request) => getResponse(request, AGENT_VALUES).subarray(0, 6),
      'bad SNMP response: truncated value',
    ],
  ];

  for (const [name, build, error] of badReplies) {
    test(`rejects ${name}`, async () => {
      const agent = await fakeAgent(build);

      const { runtime } = await runCheck(
        { type: 'snmp', host: '127.0.0.1', port: agent.port },
        { timeoutMs: 1000 },
      );

      assert.equal(runtime.status, 'offline');
      assert.equal(runtime.error, error);
      assert.equal(runtime.metrics, null);
    });
  }

  test('times out when the agent stays silent, retrying once', async () => {
    const agent = await fakeAgent(() => null);

    const { runtime } = await runCheck(
      { type: 'snmp', host: '127.0.0.1', port: agent.port },
      { timeoutMs: 150 },
    );

    assert.equal(runtime.status, 'offline');
    assert.equal(runtime.error, 'no SNMP response (timed out)');
    assert.equal(runtime.metrics, null);
    assert.equal(agent.requests.length, 2, 'both attempts reached the agent');
  });
});

describe('snmp walks', () => {
  const ROOT = '1.3.6.1.2.1';
  const OBJECTS = [
    ['1.3.6.1.2.1.1.1.0', ber(0x04, Buffer.from('TrueNAS-SCALE-24.04'))],
    ['1.3.6.1.2.1.1.2.0', berOid('1.3.6.1.4.1.50536')],
    ['1.3.6.1.2.1.1.3.0', ber(0x43, unsignedBytes(123456700))],
    ['1.3.6.1.2.1.1.4.0', ber(0x04, Buffer.from('ops@lab.test'))],
    // A MAC address and a 64-bit counter, which must not print as a name or a rounded number.
    ['1.3.6.1.2.1.2.2.1.6.1', ber(0x04, Buffer.from([0x00, 0x11, 0x22, 0x33, 0x44, 0x55]))],
    ['1.3.6.1.2.1.2.2.1.10.1', ber(0x46, Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]))],
  ];

  test('lists the subtree in order and stops at the end of the view', async () => {
    const agent = await fakeAgent((request) => nextInTable(request, OBJECTS, ROOT));

    const result = await snmpWalk({ host: '127.0.0.1', port: agent.port, timeoutMs: 1000 });

    assert.equal(result.ok, true);
    assert.deepEqual(result.objects, [
      { oid: '1.3.6.1.2.1.1.1.0', value: 'TrueNAS-SCALE-24.04' },
      // An OID value is read as an OID, not as hex.
      { oid: '1.3.6.1.2.1.1.2.0', value: '1.3.6.1.4.1.50536' },
      { oid: '1.3.6.1.2.1.1.3.0', value: 123456700 },
      { oid: '1.3.6.1.2.1.1.4.0', value: 'ops@lab.test' },
      { oid: '1.3.6.1.2.1.2.2.1.6.1', value: { hex: '001122334455' } },
      { oid: '1.3.6.1.2.1.2.2.1.10.1', value: 18446744073709551615n },
    ]);
    assert.equal(result.truncated, false);
    assert.ok(agent.requests.every((request) => request.type === 0xa1), 'every request is a GETNEXT');
    assert.equal(agent.requests[0].oids[0], ROOT);
    assert.equal(agent.requests[0].community, 'public');
  });

  test('stops when the agent steps outside the root', async () => {
    const objects = [
      ['1.3.6.1.2.1.1.1.0', ber(0x04, Buffer.from('core-sw'))],
      ['1.3.6.1.2.2.0.0', ber(0x02, Buffer.from([1]))],
    ];
    const agent = await fakeAgent((request) => nextInTable(request, objects, ROOT));

    const result = await snmpWalk({ host: '127.0.0.1', port: agent.port, timeoutMs: 1000 });

    assert.equal(result.ok, true);
    assert.deepEqual(result.objects, [{ oid: '1.3.6.1.2.1.1.1.0', value: 'core-sw' }]);
    // The root, then the one object in it; the answer that left the tree ends the walk.
    assert.equal(agent.requests.length, 2);
  });

  test('stops at the cap and says the list was cut', async () => {
    const agent = await fakeAgent((request) => nextInTable(request, OBJECTS, ROOT));

    const result = await snmpWalk({ host: '127.0.0.1', port: agent.port, timeoutMs: 1000, maxOids: 2 });

    assert.deepEqual(
      result.objects.map((entry) => entry.oid),
      ['1.3.6.1.2.1.1.1.0', '1.3.6.1.2.1.1.2.0'],
    );
    assert.equal(result.truncated, true);
    // Root, first, second: the third is asked for only to learn that more exists.
    assert.equal(agent.requests.length, 3);
  });

  test('reports a silent agent and asks nothing further', async () => {
    const agent = await fakeAgent(() => null);

    const result = await snmpWalk({ host: '127.0.0.1', port: agent.port, timeoutMs: 100 });

    assert.deepEqual(result, { ok: false, error: 'no SNMP response (timed out)' });
    assert.equal(agent.requests.length, 1, 'a walk stops at the first unanswered request');
  });

  test('gives a slow agent no more than the deadline of the whole walk', async () => {
    const many = Array.from({ length: 40 }, (_, index) => [
      `1.3.6.1.2.1.1.9.1.${index}`,
      ber(0x02, Buffer.from([index])),
    ]);
    // Every object is answered, but 40 ms late: without a budget the walk would take 1.6 s.
    const agent = await fakeAgent((request) => nextInTable(request, many, ROOT), 40);

    const started = Date.now();
    const result = await snmpWalk({
      host: '127.0.0.1',
      port: agent.port,
      timeoutMs: 1000,
      budgetMs: 150,
    });
    const elapsed = Date.now() - started;

    assert.equal(result.ok, false);
    assert.ok(elapsed < 600, `the walk ran for ${elapsed}ms`);
    assert.ok(agent.requests.length < many.length, 'the budget did not stop the walk early');
  });
});

describe('environment overrides', () => {
  test('uses the default SNMP community, but never over one a node sets', async () => {
    const agent = await fakeAgent((request) => getResponse(request, AGENT_VALUES));
    const env = { community: 'netwatch' };

    await runCheck({ type: 'snmp', host: '127.0.0.1', port: agent.port }, { timeoutMs: 1000 }, env);
    assert.equal(agent.requests[0].community, 'netwatch');

    await runCheck(
      { type: 'snmp', host: '127.0.0.1', port: agent.port, community: 'file' },
      { timeoutMs: 1000 },
      env,
    );
    assert.equal(agent.requests[1].community, 'file');
  });

  test('takes the webhook from the environment without putting it in the config', () => {
    const monitor = monitorFor([], { alerts: { webhook: 'http://127.0.0.1:1/file' } }, {
      webhook: 'http://127.0.0.1:2/env',
    });

    assert.equal(monitor.alerts.enabled, true);
    // The file's value is what a save writes back, so the override must not land there.
    assert.equal(monitor.config.alerts.webhook, 'http://127.0.0.1:1/file');
    assert.equal(monitorFor([], {}, { webhook: 'http://127.0.0.1:2/env' }).alerts.enabled, true);
    const formatted = monitorFor([], {}, { webhook: 'http://127.0.0.1:2/env', webhookFormat: 'slack' });
    assert.equal(formatted.alerts.status.webhooks[0].format, 'slack');
    assert.equal(
      monitorFor([], {}, { webhook: 'http://127.0.0.1:2/env' }).alerts.status.webhooks[0].format,
      'json',
    );
  });
});

describe('retry and status rules', () => {
  test('retries once after a transient failure instead of reporting an outage', async () => {
    let attempts = 0;
    const { url } = await httpTarget((req, res) => {
      attempts += 1;
      res.writeHead(attempts === 1 ? 503 : 200);
      res.end();
    });

    const started = Date.now();
    const { monitor, runtime } = await runCheck({ type: 'http', url });

    assert.equal(attempts, 2);
    assert.equal(runtime.status, 'online');
    assert.equal(runtime.fails, 0);
    assert.equal(monitor.events.some((event) => event.type === 'down'), false);
    assert.ok(Date.now() - started >= 250, 'the retry waits before trying again');
  });

  test('gives up after two failures and logs one down event', async () => {
    let attempts = 0;
    const { url } = await httpTarget((req, res) => {
      attempts += 1;
      res.writeHead(503);
      res.end();
    });

    const { monitor, runtime } = await runCheck({ type: 'http', url });

    assert.equal(attempts, 2, 'two attempts, no more');
    assert.equal(runtime.status, 'offline');
    assert.equal(monitor.events.filter((event) => event.type === 'down').length, 1);
  });

  test('applies the slow threshold to a successful check', () => {
    const monitor = monitorFor([
      {
        id: 'behind',
        name: 'behind',
        kind: 'server',
        check: { type: 'tcp', host: '127.0.0.1', port: 80, slowMs: 90 },
      },
    ]);
    const runtime = monitor.runtimes.get('behind');

    monitor.apply(runtime, { ok: true, latency: 250, error: null });
    assert.equal(runtime.status, 'degraded');
    // A card says how long it has been amber, so the state carries when the stretch began.
    assert.ok(Number.isFinite(runtime.degradedSince), 'a slow host keeps when its stretch began');
    assert.equal(
      monitor.snapshot().nodes[0].degradedSince,
      runtime.degradedSince,
      'the state does not carry when the slow stretch began',
    );
    monitor.apply(runtime, { ok: true, latency: 90, error: null });
    assert.equal(runtime.status, 'online', 'exactly at the threshold is not slow');
    assert.equal(runtime.degradedSince, null, 'a normal sample ends the stretch');
    // A failed check leaves the last values in place, so the time of the last reading is the time
    // of the last answer, not of the last attempt.
    const readAt = runtime.lastOkAt;
    assert.ok(Number.isFinite(readAt), 'a host keeps when its readings were last read');
    monitor.apply(runtime, { ok: false, latency: null, error: 'connection refused' });
    assert.equal(runtime.status, 'offline');

    assert.deepEqual(
      runtime.history.map((entry) => entry.ok),
      [true, true, false],
    );
    assert.equal(monitor.snapshot().nodes[0].uptime, 66.7);
    // The card dates its own reading, so the snapshot carries that host's clock and not only the
    // monitor's: a host whose check has stopped keeps an older time than one still answering.
    assert.ok(Number.isFinite(runtime.lastCheckAt), 'a host keeps when its own check last ran');
    assert.equal(
      monitor.snapshot().nodes[0].lastCheckAt,
      runtime.lastCheckAt,
      "the state does not carry the host's own check time",
    );
    assert.equal(runtime.lastOkAt, readAt, 'a failed check moved the time of the last reading');
    assert.equal(
      monitor.snapshot().nodes[0].lastOkAt,
      readAt,
      "the state does not carry when the host's readings were last read",
    );
  });
});

describe('longer history', () => {
  const HOUR_MS = 3600000;

  test('keeps hourly buckets for 30 days and measures the week from the last 168', () => {
    const monitor = monitorFor([{ id: 'a', name: 'a' }]);
    const runtime = monitor.runtimes.get('a');
    const nowHour = Math.floor(Date.now() / HOUR_MS);
    // Eight days ago: inside the 30 days kept, outside the week that is reported.
    monitor.record(runtime, (nowHour - 8 * 24) * HOUR_MS + 1, { ok: false, latency: null });
    for (let h = 7 * 24 - 1; h >= 0; h -= 1) {
      monitor.record(runtime, (nowHour - h) * HOUR_MS + 1, {
        ok: h !== 0,
        latency: h === 0 ? null : 5,
      });
    }
    assert.equal(runtime.hours.has(nowHour - 8 * 24), true, 'an 8-day-old hour is still kept');
    assert.equal(monitor.snapshot().nodes[0].uptime7, 99.4, 'the week starts 168 hours back');
    assert.equal(
      monitor.snapshot().nodes[0].uptime30,
      98.8,
      'the month also keeps the failure 8 days back',
    );
    // A new hour drops one older than the 30-day window.
    const oldHour = nowHour - 30 * 24;
    runtime.hours.set(oldHour, { checks: 1, fails: 1 });
    monitor.record(runtime, (nowHour + 1) * HOUR_MS + 1, { ok: true, latency: 5 });
    assert.equal(runtime.hours.has(oldHour), false, 'an hour older than 30 days is dropped');
  });

  test('writes hourly buckets to the journal, reads them back and upgrades older ones', () => {
    const nowHour = Math.floor(Date.now() / HOUR_MS);
    const nodes = [
      { id: 'a', name: 'a', check: { type: 'tcp', host: '127.0.0.1', port: 1 } },
    ];
    let saved = null;
    const monitor = new Monitor(
      { title: 'Checks', mode: 'live', nodes },
      { load: () => null, save: (data) => { saved = data; }, flush: () => {} },
      {},
    );
    monitor.record(monitor.runtimes.get('a'), nowHour * HOUR_MS + 1, { ok: true, latency: 4 });
    monitor.persist();
    assert.deepEqual(saved.nodes.a.hours, [[nowHour, 1, 0, 4, 1]]);

    const back = new Monitor(
      { title: 'Checks', mode: 'live', nodes },
      { load: () => saved, save: () => {}, flush: () => {} },
      {},
    );
    assert.equal(back.snapshot().nodes[0].uptime7, 100, 'the week came back from the journal');
    assert.equal(back.snapshot().nodes[0].uptime30, 100, 'the month came back too');
    assert.deepEqual(
      back.hourlyHistory('a'),
      [[nowHour * HOUR_MS, 1, 0, 4]],
      'the API gets the stored hourly bucket and its average latency',
    );

    // A journal from before hourly buckets holds the last day in five-minute ones.
    const fiveMinKey = Math.floor((nowHour * HOUR_MS) / 300000);
    const old = { version: 1, nodes: { a: { buckets: [[fiveMinKey, 4, 1, 40, 4]] } } };
    const upgraded = new Monitor(
      { title: 'Checks', mode: 'live', nodes },
      { load: () => old, save: () => {}, flush: () => {} },
      {},
    );
    assert.equal(upgraded.snapshot().nodes[0].uptime7, 75, 'the last day became the start of the week');
    assert.deepEqual(
      upgraded.hourlyHistory('a'),
      [[nowHour * HOUR_MS, 4, 1, 10]],
      'the day that became the first hours kept its latency too',
    );

    // A journal written before hourly buckets stored latency keeps its counts and reports no
    // average.
    const oldHours = { version: 1, nodes: { a: { hours: [[nowHour, 4, 1]] } } };
    const withoutLatency = new Monitor(
      { title: 'Checks', mode: 'live', nodes },
      { load: () => oldHours, save: () => {}, flush: () => {} },
      {},
    );
    assert.equal(withoutLatency.snapshot().nodes[0].uptime7, 75, 'old hourly rows keep the week');
    assert.deepEqual(
      withoutLatency.hourlyHistory('a'),
      [[nowHour * HOUR_MS, 4, 1, null]],
      'an old hourly row has no latency to report',
    );
  });
});

describe('a running monitor', () => {
  test('says so when the journal was written by another version', () => {
    const journal = { load: () => ({ version: 2, nodes: {} }), save: () => {}, flush: () => {} };
    const monitor = new Monitor({ title: 'Checks', mode: 'demo', nodes: [] }, journal, {});

    assert.match(
      monitor.events.map((event) => event.message).join(' | '),
      /Ignored a journal in version 2/,
      'a journal it cannot read is named, not silently dropped',
    );
  });

  test('adopts a new poll interval without dropping the counters a host has', () => {
    const monitor = monitorFor([
      { id: 'a', name: 'a', check: { type: 'tcp', host: '127.0.0.1', port: 1 } },
    ]);
    const runtime = monitor.runtimes.get('a');
    runtime.checks = 7;
    runtime.status = 'online';

    assert.equal(monitor.reconfigure({ pollMs: 1500, timeoutMs: 300 }), true);
    assert.equal(monitor.pollMs, 1500);
    assert.equal(monitor.timeoutMs, 300);
    assert.equal(runtime.checks, 7, 'history is not a setting a reload resets');
    assert.equal(runtime.status, 'online');
    assert.ok(runtime.timer, 'the host is rescheduled on the new interval');
    assert.match(monitor.events[0].message, /Now polling every 1500 ms/);
    clearTimeout(runtime.timer);
  });

  test('runs at most 32 checks at once', async () => {
    const nodes = Array.from({ length: 50 }, (_, index) => ({
      id: `h${index}`,
      name: `h${index}`,
      check: { type: 'tcp', host: '127.0.0.1', port: 1 },
    }));
    const monitor = monitorFor(nodes);
    let running = 0;
    let most = 0;
    monitor.check = async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return { ok: true, latency: 1, error: null };
    };

    await Promise.all([...monitor.runtimes.values()].map((runtime) => monitor.run(runtime)));

    assert.equal(most, 32, 'a burst waits for a slot instead of opening every socket');
    assert.equal(monitor.runtimes.size, 50);
    for (const runtime of monitor.runtimes.values()) assert.equal(runtime.status, 'online');
  });

  test('sends the first heartbeat only after a check has finished', async () => {
    const requests = [];
    const beat = track(
      http.createServer((req, res) => {
        requests.push(req.method);
        res.writeHead(200);
        res.end('ok');
      }),
    );
    const port = await listen(beat);
    const monitor = monitorFor(
      [{ id: 'a', name: 'a', check: { type: 'tcp', host: '127.0.0.1', port: 1 } }],
      { heartbeat: { url: `http://127.0.0.1:${port}/ping`, everyMs: 60000 } },
    );
    let checking = false;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    monitor.check = async () => {
      checking = true;
      await gate;
      return { ok: true, latency: 1, error: null };
    };
    monitor.start();
    try {
      await waitFor(() => checking);
      // The old behaviour pinged at once, so it would have arrived while the check still waits.
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(requests.length, 0, 'no heartbeat goes out before a check has finished');
      release();
      await waitFor(() => monitor.heartbeat.status.lastSentAt > 0);
      assert.deepEqual(requests, ['GET']);
    } finally {
      release();
      monitor.heartbeat.stop();
      clearTimeout(monitor.runtimes.get('a').timer);
    }
  });
});

// A nameserver on loopback, so a `dns` check is proven end to end instead of assumed: the
// question is parsed far enough to find its end, and every A query is answered with one address.
async function fakeNameserver(address) {
  const server = track(dgram.createSocket('udp4'));
  server.on('message', (query, remote) => {
    let offset = 12;
    while (query[offset] !== 0) offset += query[offset] + 1;
    const questionEnd = offset + 5;
    const head = Buffer.from(query.subarray(0, questionEnd));
    head[2] = 0x81; // a response, recursion available
    head[3] = 0x80;
    head.writeUInt16BE(1, 4);
    head.writeUInt16BE(1, 6);
    head.writeUInt16BE(0, 8);
    head.writeUInt16BE(0, 10);
    const answer = Buffer.from([
      0xc0, 0x0c, // the name the question asked for
      0x00, 0x01, 0x00, 0x01, // A, IN
      0x00, 0x00, 0x00, 0x3c, // 60 seconds
      0x00, 0x04,
      ...address.split('.').map(Number),
    ]);
    server.send(Buffer.concat([head, answer]), remote.port, remote.address);
  });
  const port = await new Promise((resolve) =>
    server.bind(0, '127.0.0.1', () => resolve(server.address().port)),
  );
  return `127.0.0.1:${port}`;
}

describe('dns checks', () => {
  test('reports a name that resolves, with a latency', async () => {
    const nameserver = await fakeNameserver('10.1.2.3');
    const { runtime } = await runCheck({ type: 'dns', host: 'nas.lan', server: nameserver });

    assert.equal(runtime.status, 'online', runtime.error);
    assert.equal(runtime.error, null);
    assert.ok(runtime.latency != null, 'an answer carries a latency like any other check');
  });

  test('reports a wrong answer instead of accepting any answer', async () => {
    const nameserver = await fakeNameserver('10.1.2.3');
    const { runtime } = await runCheck({
      type: 'dns',
      host: 'nas.lan',
      server: nameserver,
      expect: '10.1.2.9',
    });

    assert.equal(runtime.status, 'offline');
    assert.match(runtime.error, /resolved 10\.1\.2\.3 instead of 10\.1\.2\.9/);
  });

  test('gives up on a nameserver that never answers', async () => {
    // A closed UDP port: nothing will ever reply, so the check has to end on its own.
    const port = await freePort();
    const { runtime } = await runCheck({ type: 'dns', host: 'nas.lan', server: `127.0.0.1:${port}` });

    assert.equal(runtime.status, 'offline');
    assert.ok(runtime.error, 'a silent nameserver is reported, not waited on forever');
  });
});

describe('certificate expiry', () => {
  const inDays = (days) => new Date(Date.now() + days * 86400000).toUTCString();

  test('reads the expiry out of the certificate it was handed', () => {
    assert.equal(tlsDaysLeft({ valid_to: inDays(30) }), 30);
    assert.equal(tlsDaysLeft({ valid_to: inDays(-1) }), -1, 'an expired one reads negative');
    assert.equal(tlsDaysLeft({}), null);
    assert.equal(tlsDaysLeft(null), null);
  });

  test('shows a certificate near expiry as degraded, not down', () => {
    const monitor = monitorFor([
      { id: 'tls', name: 'tls', check: { type: 'http', url: 'https://127.0.0.1/' } },
    ]);
    const runtime = monitor.runtimes.get('tls');

    monitor.apply(runtime, { ok: true, latency: 5, error: null, metrics: { tlsDaysLeft: 3 } });
    assert.equal(runtime.status, 'degraded');

    monitor.apply(runtime, { ok: true, latency: 5, error: null, metrics: { tlsDaysLeft: 60 } });
    assert.equal(runtime.status, 'online');
  });
});
