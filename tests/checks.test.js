'use strict';

// The checkers are the product's actual job, and the API suite runs in demo mode, so nothing
// above exercises them. These tests drive Monitor in live mode against loopback targets: a
// throwaway net listener, a local http server, and a fake `ping` on PATH. No dependencies, no
// real network, and network.json is never read or written here.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { afterEach, describe, test } = require('node:test');

const { Monitor, parsePingOutput } = require('../lib/monitor');

const TIMEOUT_MS = 200;
// httpCheck uses the global agent, whose keep-alive sockets would otherwise hold the test's
// own servers open at close().
http.globalAgent.keepAlive = false;

function monitorFor(nodes, settings = {}) {
  return new Monitor(
    { title: 'Checks', mode: 'live', pollMs: 5000, timeoutMs: TIMEOUT_MS, ...settings, nodes },
    null,
  );
}

// One host, so a test only has to name the runtime it asserts on.
async function runCheck(check, settings) {
  const monitor = monitorFor([{ id: 'target', name: 'target', kind: 'server', check }], settings);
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
    monitor.apply(runtime, { ok: true, latency: 90, error: null });
    assert.equal(runtime.status, 'online', 'exactly at the threshold is not slow');
    monitor.apply(runtime, { ok: false, latency: null, error: 'connection refused' });
    assert.equal(runtime.status, 'offline');

    assert.deepEqual(
      runtime.history.map((entry) => entry.ok),
      [true, true, false],
    );
    assert.equal(monitor.snapshot().nodes[0].uptime, 66.7);
  });
});
