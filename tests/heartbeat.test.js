'use strict';

// The external heartbeat on its own: one GET on a timer, the health it keeps, and the env
// override. The server's use of it is covered in tests/api.test.js.

const assert = require('node:assert/strict');
const http = require('node:http');
const { afterEach, describe, test } = require('node:test');

const {
  Heartbeat,
  DEFAULT_EVERY_MS,
  MIN_EVERY_MS,
  MAX_EVERY_MS,
} = require('../lib/heartbeat');

// The ping uses the global agent, whose keep-alive sockets would otherwise hold a test server
// open at close().
http.globalAgent.keepAlive = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the heartbeat request');
    await sleep(10);
  }
}

const opened = [];

// A heartbeat receiver that records each request and answers with the status `respond` picks.
function receiver(respond = () => 200) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    res.writeHead(respond(requests.length));
    res.end('ok');
  });
  opened.push(server);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ base: `http://127.0.0.1:${port}`, url: `http://127.0.0.1:${port}/ping`, requests });
    });
  });
}

afterEach(async () => {
  for (const server of opened.splice(0)) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

describe('heartbeat', () => {
  test('stays off with no URL and reports the default interval', () => {
    const heartbeat = new Heartbeat({});
    assert.equal(heartbeat.status.configured, false);
    assert.equal(heartbeat.status.locked, false);
    assert.equal(heartbeat.status.everyMs, DEFAULT_EVERY_MS);
    assert.equal(heartbeat.status.lastSentAt, null);
  });

  test('sends a GET to the configured URL and records a success', async () => {
    const beat = await receiver();
    const heartbeat = new Heartbeat({ url: beat.url, everyMs: 60000 });
    try {
      assert.equal(heartbeat.status.configured, true);
      assert.equal(heartbeat.status.everyMs, 60000);
      const result = await heartbeat.ping();
      assert.equal(result.ok, true);
      assert.equal(beat.requests.length, 1);
      assert.equal(beat.requests[0].method, 'GET');
      assert.equal(beat.requests[0].url, '/ping');
      assert.equal(beat.requests[0].headers['user-agent'], 'netwatch/1.0');
      assert.ok(heartbeat.status.lastSentAt > 0);
      assert.equal(heartbeat.status.lastError, null);
      assert.equal(heartbeat.status.lastErrorAt, null);
      assert.equal(heartbeat.status.failures, 0);
    } finally {
      heartbeat.stop();
    }
  });

  test('records a failed ping and clears the error after a later success', async () => {
    const beat = await receiver((attempt) => (attempt === 1 ? 500 : 200));
    const heartbeat = new Heartbeat({ url: beat.url });
    try {
      assert.deepEqual(await heartbeat.ping(), { ok: false, error: 'HTTP 500' });
      assert.equal(heartbeat.status.failures, 1);
      assert.equal(heartbeat.status.lastError, 'HTTP 500');
      assert.ok(heartbeat.status.lastErrorAt > 0);
      assert.equal(heartbeat.status.lastSentAt, null);

      assert.deepEqual(await heartbeat.ping(), { ok: true, status: 200 });
      assert.equal(heartbeat.status.failures, 0);
      assert.equal(heartbeat.status.lastError, null);
      assert.equal(heartbeat.status.lastErrorAt, null);
      assert.ok(heartbeat.status.lastSentAt > 0);
    } finally {
      heartbeat.stop();
    }
  });

  test('starts at once and pings again on a new URL before shutting off', async () => {
    const first = await receiver();
    const second = await receiver();
    const heartbeat = new Heartbeat({ url: first.url, everyMs: 60000 });
    try {
      let changes = 0;
      heartbeat.onChange = () => {
        changes += 1;
      };
      heartbeat.start();
      await waitFor(() => first.requests.length === 1);
      // Starting the timer sends one ping straight away, so a fresh setup is proven rather than
      // waiting five minutes for the first tick.
      assert.equal(changes, 1);

      assert.equal(heartbeat.configure({ url: second.url, everyMs: 60000 }), null);
      await waitFor(() => second.requests.length === 1);
      assert.equal(first.requests.length, 1, 'the old URL is not pinged again');
      assert.equal(heartbeat.status.lastError, null);

      assert.equal(heartbeat.configure(null), null);
      assert.equal(heartbeat.status.configured, false);
      assert.equal(heartbeat.status.lastSentAt, null, 'turning it off clears the old URL history');
      await sleep(50);
      assert.equal(second.requests.length, 1, 'no request follows after it is turned off');
    } finally {
      heartbeat.stop();
    }
  });

  test('an env URL outranks the file and locks it while the interval still changes', async () => {
    const fileBeat = await receiver();
    const envBeat = await receiver();
    const heartbeat = new Heartbeat(
      { url: fileBeat.url, everyMs: 60000 },
      { url: envBeat.url },
    );
    try {
      assert.equal(heartbeat.status.configured, true);
      assert.equal(heartbeat.status.locked, true);
      assert.equal((await heartbeat.ping()).ok, true);
      assert.equal(envBeat.requests.length, 1);
      assert.equal(fileBeat.requests.length, 0, 'the file URL is never contacted while env is set');

      assert.equal(heartbeat.configure({ everyMs: 120000 }), null);
      assert.equal(heartbeat.status.everyMs, 120000);
      assert.equal(heartbeat.status.configured, true);
      assert.equal((await heartbeat.ping()).ok, true);
      assert.equal(envBeat.requests.length, 2);
    } finally {
      heartbeat.stop();
    }
  });

  test('rejects a bad URL or interval and keeps the working heartbeat', async () => {
    const beat = await receiver();
    const heartbeat = new Heartbeat({ url: beat.url, everyMs: 60000 });
    try {
      assert.equal(
        heartbeat.configure({ url: 'ftp://example.invalid/ping', everyMs: 120000 }),
        'heartbeat.url must be an http or https URL',
      );
      assert.equal(
        heartbeat.configure({ url: beat.url, everyMs: MIN_EVERY_MS - 1 }),
        `heartbeat.everyMs must be a whole number of milliseconds from ${MIN_EVERY_MS} to ${MAX_EVERY_MS}`,
      );
      assert.equal(
        heartbeat.configure({ url: beat.url, everyMs: MAX_EVERY_MS + 1 }),
        `heartbeat.everyMs must be a whole number of milliseconds from ${MIN_EVERY_MS} to ${MAX_EVERY_MS}`,
      );
      assert.equal(heartbeat.status.configured, true);
      assert.equal(heartbeat.status.everyMs, 60000);
      assert.equal((await heartbeat.ping()).ok, true);
    } finally {
      heartbeat.stop();
    }
  });

  test('records a refused connection as an error instead of throwing', async () => {
    const heartbeat = new Heartbeat({ url: 'http://127.0.0.1:1/ping' });
    try {
      const result = await heartbeat.ping();
      assert.equal(result.ok, false);
      assert.ok(result.error);
      assert.equal(heartbeat.status.failures, 1);
      assert.equal(heartbeat.status.lastError, result.error);
    } finally {
      heartbeat.stop();
    }
  });
});
