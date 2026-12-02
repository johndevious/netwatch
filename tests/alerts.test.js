'use strict';

// Alert delivery against a local webhook: what gets posted, what the quiet window swallows,
// and how a failing webhook is retried.

const assert = require('node:assert/strict');
const http = require('node:http');
const { afterEach, describe, test } = require('node:test');

const { Alerts } = require('../lib/alerts');

// Alerts posts through the global agent, whose keep-alive sockets would otherwise hold the
// test's own webhook server open at close().
http.globalAgent.keepAlive = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the webhook');
    await sleep(10);
  }
}

const opened = [];

// A webhook that records every body; `respond(attempt)` picks the status to answer with.
function webhook(respond = () => 200) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      requests.push({ method: req.method, headers: req.headers, body: raw ? JSON.parse(raw) : null });
      res.writeHead(respond(requests.length));
      res.end();
    });
  });
  opened.push(server);

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () =>
      resolve({ url: `http://127.0.0.1:${server.address().port}/hook`, requests }),
    );
  });
}

function alert(event = 'down', id = 'nas-01') {
  return {
    event,
    id,
    host: id,
    address: '10.0.0.5',
    status: event === 'down' ? 'offline' : 'online',
    message: `${id} is not responding`,
    error: 'no reply',
    latency: null,
  };
}

afterEach(async () => {
  for (const server of opened.splice(0)) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

describe('alerts', () => {
  test('stays disabled without a webhook', () => {
    const alerts = new Alerts({}, true);

    assert.equal(alerts.enabled, false);
    alerts.notify(alert()); // nothing to send, and nothing to throw
  });

  test('stays disabled for a webhook that is not http', () => {
    assert.equal(new Alerts({ webhook: 'ftp://example.invalid/hook' }, true).enabled, false);
    assert.equal(new Alerts({ webhook: 'not a url' }, true).enabled, false);
  });

  test('stays disabled in demo mode even with a valid webhook', () => {
    // Demo mode drops the target, which is what makes notify() a no-op everywhere.
    assert.equal(new Alerts({ webhook: 'http://127.0.0.1:9/hook' }, false).enabled, false);
  });

  test('posts the alert as JSON', async () => {
    const hook = await webhook();
    const alerts = new Alerts({ webhook: hook.url }, true);
    assert.equal(alerts.enabled, true);

    alerts.notify(alert());
    await waitFor(() => hook.requests.length === 1);

    const [sent] = hook.requests;
    assert.equal(sent.method, 'POST');
    assert.equal(sent.headers['content-type'], 'application/json');
    assert.equal(sent.headers['user-agent'], 'netwatch/1.0');
    assert.equal(sent.body.event, 'down');
    assert.equal(sent.body.id, 'nas-01');
    assert.equal(sent.body.host, 'nas-01');
    assert.equal(sent.body.status, 'offline');
    assert.equal(sent.body.address, '10.0.0.5');
    assert.equal(sent.body.error, 'no reply');
    assert.equal(sent.body.message, 'nas-01 is not responding');
    assert.equal(new Date(sent.body.at).toISOString(), sent.body.at, 'at is an ISO timestamp');
  });

  test('keeps one alert per host and event inside the quiet window', async () => {
    const hook = await webhook();
    const alerts = new Alerts({ webhook: hook.url, quietMs: 100 }, true);

    alerts.notify(alert('down', 'nas-01'));
    alerts.notify(alert('down', 'nas-01')); // same host and event: suppressed
    alerts.notify(alert('up', 'nas-01')); // a recovery is its own key
    alerts.notify(alert('down', 'db-01')); // another host is its own key
    await waitFor(() => hook.requests.length === 3);
    assert.equal(hook.requests.length, 3);

    await sleep(120);
    alerts.notify(alert('down', 'nas-01')); // the window has passed
    await waitFor(() => hook.requests.length === 4);
    assert.deepEqual(
      hook.requests.map((sent) => `${sent.body.id}:${sent.body.event}`).sort(),
      ['db-01:down', 'nas-01:down', 'nas-01:down', 'nas-01:up'],
    );
  });

  test('retries a failing webhook and succeeds on the third attempt', async () => {
    const hook = await webhook((attempt) => (attempt < 3 ? 500 : 200));
    const alerts = new Alerts({ webhook: hook.url }, true);

    const result = await alerts.send(alert());

    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
    assert.equal(hook.requests.length, 3);
  });

  test('gives up after three attempts without throwing', async () => {
    const hook = await webhook(() => 500);
    const alerts = new Alerts({ webhook: hook.url }, true);

    // deliver() is fire and forget: it must not raise into the caller.
    assert.doesNotThrow(() => alerts.deliver(alert()));

    await waitFor(() => hook.requests.length === 3);
    await sleep(50);
    assert.equal(hook.requests.length, 3, 'no fourth attempt');
  });

  test('sends a single test alert', async () => {
    const hook = await webhook();
    const alerts = new Alerts({ webhook: hook.url }, true);

    const result = await alerts.test();

    assert.equal(result.ok, true);
    assert.equal(hook.requests.length, 1);
    assert.equal(hook.requests[0].body.event, 'test');
    assert.equal(hook.requests[0].body.id, 'netwatch');
    assert.match(hook.requests[0].body.message, /Test alert/);
  });
});
