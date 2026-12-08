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

// The client is a hand-rolled BER codec, so the fake agent encodes and decodes BER itself
// rather than borrowing it: a bug shared by both sides would answer its own question.
const SNMP_UPTIME = '1.3.6.1.2.1.1.3.0';
const SNMP_NAME = '1.3.6.1.2.1.1.5.0';

function berLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  for (let value = length; value > 0; value = Math.floor(value / 256)) bytes.unshift(value & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function ber(tag, body) {
  return Buffer.concat([Buffer.from([tag]), berLength(body.length), body]);
}

function unsignedBytes(value) {
  const bytes = [value & 0xff];
  for (let rest = Math.floor(value / 256); rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest & 0xff);
  return Buffer.from(bytes);
}

function berInteger(value) {
  const bytes = unsignedBytes(value);
  if (bytes[0] & 0x80) return ber(0x02, Buffer.concat([Buffer.from([0]), bytes]));
  return ber(0x02, bytes);
}

function berOid(text) {
  const parts = text.split('.').map(Number);
  const bytes = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    const chunk = [part & 0x7f];
    for (let rest = Math.floor(part / 128); rest > 0; rest = Math.floor(rest / 128)) {
      chunk.unshift((rest & 0x7f) | 0x80);
    }
    bytes.push(...chunk);
  }
  return ber(0x06, Buffer.from(bytes));
}

const AGENT_VALUES = {
  [SNMP_UPTIME]: ber(0x43, unsignedBytes(123456700)),
  [SNMP_NAME]: ber(0x04, Buffer.from('core-sw', 'utf8')),
};

function readTlv(buffer, offset) {
  const tag = buffer[offset];
  let length = buffer[offset + 1];
  let header = 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let index = 0; index < count; index += 1) length = length * 256 + buffer[offset + 2 + index];
    header += count;
  }
  return { tag, start: offset + header, end: offset + header + length };
}

function childrenOf(buffer, node) {
  const nodes = [];
  for (let offset = node.start; offset < node.end; ) {
    const child = readTlv(buffer, offset);
    nodes.push(child);
    offset = child.end;
  }
  return nodes;
}

function unsignedOf(buffer, node) {
  let value = 0;
  for (let index = node.start; index < node.end; index += 1) value = value * 256 + buffer[index];
  return value;
}

function oidOf(buffer, node) {
  const parts = [Math.floor(buffer[node.start] / 40), buffer[node.start] % 40];
  let value = 0;
  for (let index = node.start + 1; index < node.end; index += 1) {
    value = value * 128 + (buffer[index] & 0x7f);
    if (!(buffer[index] & 0x80)) {
      parts.push(value);
      value = 0;
    }
  }
  return parts.join('.');
}

// What the client actually put on the wire: version, community, request id and the OIDs it
// asked for, so the fake answers those and a wrong request cannot pass.
function parseGetRequest(message) {
  const root = readTlv(message, 0);
  const [version, community, pdu] = childrenOf(message, root);
  const [requestId, , , varbinds] = childrenOf(message, pdu);
  return {
    version: unsignedOf(message, version),
    community: message.subarray(community.start, community.end).toString('utf8'),
    requestId: unsignedOf(message, requestId),
    oids: childrenOf(message, varbinds).map((varbind) => oidOf(message, childrenOf(message, varbind)[0])),
  };
}

function getResponse(request, values, errorStatus = 0) {
  const varbinds = request.oids.map((oid) =>
    ber(0x30, Buffer.concat([berOid(oid), values[oid] || ber(0x80, Buffer.alloc(0))])),
  );
  const pdu = ber(
    0xa2,
    Buffer.concat([
      berInteger(request.requestId),
      berInteger(errorStatus),
      berInteger(0),
      ber(0x30, Buffer.concat(varbinds)),
    ]),
  );
  return ber(0x30, Buffer.concat([berInteger(request.version), ber(0x04, Buffer.from(request.community)), pdu]));
}

// A UDP agent in this process; `reply` returns the bytes to answer with, or null to stay quiet.
function fakeAgent(reply) {
  const socket = dgram.createSocket('udp4');
  const requests = [];
  socket.on('message', (message, from) => {
    let request;
    try {
      request = parseGetRequest(message);
    } catch {
      return;
    }
    requests.push(request);
    const response = reply(request);
    if (response) socket.send(response, from.port, from.address);
  });

  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => {
      track(socket);
      resolve({ port: socket.address().port, requests });
    });
  });
}

describe('snmp checks', () => {
  test('reads sysUpTime and sysName from the agent', async () => {
    const agent = await fakeAgent((request) => getResponse(request, AGENT_VALUES));

    const { runtime } = await runCheck(
      { type: 'snmp', host: '127.0.0.1', port: agent.port },
      { timeoutMs: 1000 },
    );

    assert.equal(runtime.status, 'online');
    assert.equal(runtime.error, null);
    assert.equal(typeof runtime.latency, 'number');
    // TimeTicks are hundredths of a second; the dashboard shows seconds.
    assert.deepEqual(runtime.metrics, { sysUptime: 1234567, sysName: 'core-sw' });

    // It asked for exactly those two scalars, as v2c, with the default community.
    assert.deepEqual(agent.requests[0].oids, [SNMP_UPTIME, SNMP_NAME]);
    assert.equal(agent.requests[0].community, 'public');
    assert.equal(agent.requests[0].version, 1);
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
    assert.deepEqual(runtime.metrics, { sysUptime: null, sysName: null });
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
