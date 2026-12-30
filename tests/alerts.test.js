'use strict';

// Alert delivery against a local webhook: what gets posted, what the quiet window swallows,
// and how a failing webhook is retried.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { afterEach, describe, test } = require('node:test');

const { Alerts } = require('../lib/alerts');
const { Journal } = require('../lib/journal');
const { Monitor, maintenanceOf, maintenanceAt, maintenanceActive } = require('../lib/monitor');
const { smtpServer } = require('./fake-smtp');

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
      // ntfy gets a plain-text body; the JSON formats keep the parsed object the other tests read.
      let body = raw || null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        // A plain-text format is still readable as the raw string.
      }
      requests.push({ method: req.method, headers: req.headers, body });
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

// The fake relay closures, kept beside the webhook ones so a failing test cannot leak a server.
const openedMail = [];
async function mailbox(options) {
  const server = await smtpServer(options);
  openedMail.push(server);
  return server;
}

const emailBlock = (port, extra = {}) => ({
  host: '127.0.0.1',
  port,
  tls: 'none',
  from: 'netwatch@lab.test',
  to: ['ops@lab.test'],
  ...extra,
});

afterEach(async () => {
  for (const server of openedMail.splice(0)) await server.close();
  for (const server of opened.splice(0)) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

describe('alerts', () => {
  test('stays disabled without a webhook', () => {
    const alerts = new Alerts({}, true);

    assert.equal(alerts.enabled, false);
    assert.equal(alerts.notify(alert()), false); // nothing to send, and nothing to throw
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

    assert.equal(alerts.notify(alert('down', 'nas-01')), true);
    assert.equal(alerts.notify(alert('down', 'nas-01')), false); // same host and event: suppressed
    assert.equal(alerts.notify(alert('up', 'nas-01')), true); // a recovery is its own key
    assert.equal(alerts.notify(alert('down', 'db-01')), true); // another host is its own key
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

  test('forgets a quiet window that has passed, and nothing that has not', async () => {
    const hook = await webhook();
    const alerts = new Alerts({ webhook: hook.url, quietMs: 100 }, true);

    alerts.notify(alert('down', 'gone-01'));
    await waitFor(() => hook.requests.length === 1);

    await sleep(110); // gone-01 is past its window, so the next send may drop it
    // The three calls below are one tick apart, so kept-01's window cannot close in between no
    // matter how slow the delivery is.
    alerts.notify(alert('down', 'kept-01'));
    alerts.notify(alert('down', 'other-01')); // a send that sweeps while kept-01 is still fresh
    alerts.notify(alert('down', 'kept-01')); // still inside its window: nothing may be delivered
    await waitFor(() => hook.requests.length === 3);
    await sleep(50);
    assert.equal(hook.requests.length, 3, 'a fresh entry still suppresses after another key swept');
    // A host that leaves the config is nobody's to clean up, so the stale key has to go here.
    assert.equal(alerts.lastSent.has('gone-01:down'), false);
    assert.equal(alerts.lastSent.has('kept-01:down'), true);
  });

  test('retries a failing webhook and succeeds on the third attempt', async () => {
    const hook = await webhook((attempt) => (attempt < 3 ? 500 : 200));
    const alerts = new Alerts({ webhook: hook.url }, true);

    const result = await alerts.sendToWebhook(alert());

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

  // The failure a restart policy cannot see: the process is fine, the checks are not running,
  // and every host keeps showing the status it had. One message per silent stretch.
  test('alerts on itself when no check has completed for long enough', async () => {
    const hook = await webhook();
    const monitor = new Monitor(
      { mode: 'live', pollMs: 5000, nodes: [{ id: 'a', name: 'a', kind: 'server', tier: 3 }], alerts: { webhook: hook.url, quietMs: 0 } },
      null,
      {},
    );

    monitor.lastCheckAt = Date.now() - monitor.blindMs - 5000;
    monitor.checkBlindness();
    await waitFor(() => hook.requests.length === 1);
    assert.equal(hook.requests[0].body.event, 'blind');
    assert.equal(hook.requests[0].body.id, 'netwatch');
    assert.match(hook.requests[0].body.message, /no check for/);

    // Still silent: the stretch has already been reported.
    monitor.checkBlindness();
    await sleep(50);
    assert.equal(hook.requests.length, 1);

    // A completed check re-arms it, so the next silence is a new one.
    monitor.lastCheckAt = Date.now() - monitor.blindMs - 5000;
    monitor.blindAlertedAt = null;
    monitor.checkBlindness();
    await waitFor(() => hook.requests.length === 2);
  });

  // A host that answers slowly is the failure nothing else reports: every check still succeeds,
  // so the row only looks warm, and a link at 400 ms for an afternoon goes unnoticed.
  test('alerts once when a host stays slow, and again when it recovers', async () => {
    const hook = await webhook();
    const monitor = new Monitor(
      {
        mode: 'live',
        pollMs: 5000,
        nodes: [
          {
            id: 'nas-01',
            name: 'nas-01',
            kind: 'server',
            tier: 3,
            check: { type: 'tcp', host: '127.0.0.1', port: 9, slowMs: 100 },
          },
        ],
        alerts: { webhook: hook.url, quietMs: 0, degradedMs: 60 },
      },
      null,
      {},
    );
    const runtime = monitor.runtimes.get('nas-01');
    const slow = { ok: true, latency: 400, error: null, metrics: null };
    const fast = { ok: true, latency: 20, error: null, metrics: null };

    // Slow, normal, slow again: one good sample starts the stretch over, so nothing is sent and
    // a link bouncing across slowMs never accumulates its way into a page.
    monitor.apply(runtime, slow);
    monitor.apply(runtime, fast);
    monitor.apply(runtime, slow);
    monitor.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 0, 'a sample back inside the threshold resets the stretch');

    // Slow on every sample for longer than degradedMs: one message, not one per poll.
    await sleep(70);
    monitor.apply(runtime, slow);
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 1);
    const [sent] = hook.requests;
    assert.equal(sent.body.event, 'degraded');
    assert.equal(sent.body.id, 'nas-01');
    assert.equal(sent.body.status, 'degraded');
    assert.equal(sent.body.latency, 400);
    assert.match(sent.body.message, /has been slow for 1 min \(400 ms\)/);

    monitor.apply(runtime, slow);
    monitor.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 1, 'a slow host is reported once, not every poll');

    // The way back is worth knowing too, and re-arms the alert for the next stretch.
    monitor.apply(runtime, fast);
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 2);
    assert.equal(hook.requests[1].body.event, 'recovered');
    assert.equal(hook.requests[1].body.status, 'online');
    assert.match(hook.requests[1].body.message, /responding normally again/);
  });

  // A certificate has a fixed date, so the warning is one page when it enters the window and one
  // answer when a renewal takes it out again — not a poll every time the same date is read.
  test('pages when a certificate enters its warning window, and again when it is renewed', async () => {
    const hook = await webhook();
    const monitor = new Monitor(
      {
        mode: 'live',
        pollMs: 5000,
        nodes: [
          {
            id: 'web-01',
            name: 'web-01',
            kind: 'server',
            tier: 3,
            check: { type: 'http', url: 'https://127.0.0.1/' },
          },
        ],
        alerts: { webhook: hook.url, quietMs: 0, windowMs: 0 },
      },
      null,
      {},
    );
    const runtime = monitor.runtimes.get('web-01');
    const cert = (days) => ({ ok: true, latency: 5, error: null, metrics: { tlsDaysLeft: days } });
    const fail = { ok: false, latency: null, error: 'connection refused' };

    monitor.apply(runtime, cert(30));
    monitor.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 0, 'a certificate outside the window paged someone');

    monitor.apply(runtime, cert(3));
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 1);
    const warning = hook.requests[0].body;
    assert.equal(warning.event, 'cert');
    assert.equal(warning.id, 'web-01');
    assert.equal(warning.status, 'degraded');
    assert.equal(warning.message, 'web-01 TLS certificate expires in 3 days');
    assert.match(monitor.alerts.messageFor(warning).subject, /web-01 TLS certificate expires soon/);
    assert.equal(runtime.certAlerted, true);

    monitor.apply(runtime, cert(2));
    monitor.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 1, 'the same warning went out on another check');

    // A failed check has no certificate to read; it is an outage, not a renewal.
    monitor.apply(runtime, fail);
    monitor.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 1, 'a failed check was read as a renewal');
    monitor.apply(runtime, cert(2));
    monitor.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 1, 'the unchanged certificate paged again after the outage');

    monitor.apply(runtime, cert(60));
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 2);
    const renewed = hook.requests[1].body;
    assert.equal(renewed.event, 'renewed');
    assert.equal(renewed.status, 'online');
    assert.equal(renewed.message, 'web-01 TLS certificate renewed — expires in 60 days');
    assert.match(monitor.alerts.messageFor(renewed).subject, /web-01 TLS certificate renewed/);
    assert.equal(runtime.certAlerted, false);
  });

  // A host muted when its certificate enters the window has not been told. The warning waits for
  // the next check instead of being marked as reported and lost for the life of the certificate.
  test('does not lose a certificate warning to a mute', async () => {
    const hook = await webhook();
    const monitor = new Monitor(
      {
        mode: 'live',
        pollMs: 5000,
        nodes: [
          {
            id: 'web-01',
            name: 'web-01',
            kind: 'server',
            tier: 3,
            check: { type: 'http', url: 'https://127.0.0.1/' },
          },
        ],
        alerts: { webhook: hook.url, quietMs: 0, windowMs: 0 },
      },
      null,
      {},
    );
    const runtime = monitor.runtimes.get('web-01');
    const cert = (days) => ({ ok: true, latency: 5, error: null, metrics: { tlsDaysLeft: days } });

    monitor.muteNode('web-01', 30);
    monitor.apply(runtime, cert(3));
    monitor.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 0, 'a muted host paged');
    assert.equal(runtime.certAlerted, false);

    monitor.muteNode('web-01', 0);
    monitor.apply(runtime, cert(3));
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 1);
    assert.equal(hook.requests[0].body.event, 'cert');
  });

  // A restart must not turn one certificate warning into a page per start, while a renewal after
  // the restart still has an answer to give.
  test('remembers a reported certificate warning across a restart', async () => {
    const hook = await webhook();
    const config = {
      mode: 'live',
      pollMs: 5000,
      nodes: [
        {
          id: 'web-01',
          name: 'web-01',
          kind: 'server',
          tier: 3,
          check: { type: 'http', url: 'https://127.0.0.1/' },
        },
      ],
      alerts: { webhook: hook.url, quietMs: 0, windowMs: 0 },
    };
    const cert = (days) => ({ ok: true, latency: 5, error: null, metrics: { tlsDaysLeft: days } });

    const first = new Monitor(config, null, {});
    first.apply(first.runtimes.get('web-01'), cert(3));
    first.flushAlerts();
    await waitFor(() => hook.requests.length === 1);

    let saved = null;
    first.journal = {
      save: (data) => {
        saved = data;
      },
      flush: () => {},
    };
    first.persist();
    assert.equal(saved.nodes['web-01'].certAlerted, true);

    const second = new Monitor(config, null, {});
    second.restore(saved);
    const runtime = second.runtimes.get('web-01');
    assert.equal(runtime.certAlerted, true);
    second.apply(runtime, cert(3));
    second.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 1, 'a restart paged again for the same certificate');

    second.apply(runtime, cert(60));
    second.flushAlerts();
    await waitFor(() => hook.requests.length === 2);
    assert.equal(hook.requests[1].body.event, 'renewed');
  });

  // A boot that never gets a check done is the same failure on a different clock, and the
  // baseline has to be the start rather than a completion that never happened.
  test('alerts on itself when no check has completed since it started', async () => {
    const hook = await webhook();
    const monitor = new Monitor(
      { mode: 'live', pollMs: 5000, nodes: [{ id: 'a', name: 'a', kind: 'server', tier: 3 }], alerts: { webhook: hook.url, quietMs: 0 } },
      null,
      {},
    );

    assert.equal(monitor.lastCheckAt, null, 'nothing has completed yet');
    monitor.startedAt = Date.now() - monitor.blindMs - 5000;
    monitor.checkBlindness();

    await waitFor(() => hook.requests.length === 1);
    assert.equal(hook.requests[0].body.event, 'blind');
    assert.equal(hook.requests[0].body.id, 'netwatch');
    assert.match(hook.requests[0].body.message, /has completed no check for/);
  });

  // One failed check is a dropped answer as often as an outage. The next check tells them apart, so
  // that is what a page waits for; the card still says offline at the first one.
  test('pages a host only after it fails two checks in a row', async () => {
    const hook = await webhook();
    const monitor = new Monitor(
      {
        mode: 'live',
        pollMs: 5000,
        nodes: [
          {
            id: 'nas-01',
            name: 'nas-01',
            kind: 'server',
            tier: 3,
            check: { type: 'tcp', host: '127.0.0.1', port: 9 },
          },
        ],
        alerts: { webhook: hook.url, quietMs: 0, windowMs: 0 },
      },
      null,
      {},
    );
    const runtime = monitor.runtimes.get('nas-01');
    const fail = { ok: false, latency: null, error: 'connection refused' };
    const ok = { ok: true, latency: 4, error: null };

    monitor.apply(runtime, fail);
    monitor.flushAlerts();
    await sleep(50);
    assert.equal(runtime.status, 'offline', 'the card says offline at the first failed check');
    assert.equal(hook.requests.length, 0, 'one failed check paged someone');

    // The blip is over before the second check came round, so nobody was told about it either way.
    monitor.apply(runtime, ok);
    monitor.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 0, 'a blip answered with a recovery nobody was owed');

    monitor.apply(runtime, fail);
    monitor.apply(runtime, fail);
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 1);
    assert.equal(hook.requests[0].body.event, 'down');
    assert.equal(hook.requests[0].body.status, 'offline');
    assert.match(hook.requests[0].body.message, /is not responding — connection refused/);

    // A third failed check is the same outage, already reported.
    monitor.apply(runtime, fail);
    monitor.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 1, 'one page per outage, not one per failed check');

    monitor.apply(runtime, ok);
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 2);
    assert.equal(hook.requests[1].body.event, 'up');
    assert.equal(hook.requests[1].body.status, 'online');
  });

  test('reminds once per repeat period while a host stays down', async () => {
    const hook = await webhook();
    const monitor = new Monitor(
      {
        mode: 'live',
        pollMs: 5000,
        nodes: [
          {
            id: 'nas-01',
            name: 'nas-01',
            kind: 'server',
            tier: 3,
            check: { type: 'tcp', host: '127.0.0.1', port: 9 },
          },
        ],
        alerts: { webhook: hook.url, quietMs: 0, windowMs: 0, repeatMs: 60000 },
      },
      null,
      {},
    );
    const runtime = monitor.runtimes.get('nas-01');
    const fail = { ok: false, latency: null, error: 'no reply' };
    monitor.apply(runtime, fail);
    monitor.apply(runtime, fail);
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 1);
    assert.equal(hook.requests[0].body.repeat, undefined);

    // A failed check still inside the repeat period sends nothing.
    monitor.apply(runtime, fail);
    monitor.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 1);

    // Move the last page back one period: the next failed check is worth a reminder.
    runtime.downAlertedAt = Date.now() - 61000;
    monitor.apply(runtime, fail);
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 2);
    assert.equal(hook.requests[1].body.event, 'down');
    assert.equal(hook.requests[1].body.repeat, true);
    assert.match(monitor.alerts.messageFor(hook.requests[1].body).subject, /is still down/);
    await sleep(50);
    assert.equal(hook.requests.length, 2, 'a reminder is not sent on every check once it is due');
  });

  test('drops pages inside a maintenance window and pages once it ends', async () => {
    const hook = await webhook();
    const monitor = new Monitor(
      {
        mode: 'live',
        pollMs: 5000,
        nodes: [
          {
            id: 'nas-01',
            name: 'nas-01',
            kind: 'server',
            tier: 3,
            check: { type: 'tcp', host: '127.0.0.1', port: 9 },
          },
        ],
        alerts: { webhook: hook.url, quietMs: 0, windowMs: 0 },
        maintenance: [
          {
            id: 'mw-now',
            start: new Date(Date.now() - 60000).toISOString(),
            end: new Date(Date.now() + 3600000).toISOString(),
            nodes: ['nas-01'],
            note: 'Firmware',
          },
        ],
      },
      null,
      {},
    );
    const runtime = monitor.runtimes.get('nas-01');
    const fail = { ok: false, latency: null, error: 'no reply' };
    monitor.apply(runtime, fail);
    monitor.apply(runtime, fail);
    monitor.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 0, 'a page went out during maintenance');
    assert.equal(runtime.downAlerted, false);
    assert.equal(monitor.snapshot().maintenance[0].active, true);

    // A window for another host does not cover this one, so the next failed check pages.
    monitor.setMaintenance([
      { id: 'mw-other', start: Date.now() - 60000, end: Date.now() + 3600000, nodes: ['other'] },
    ]);
    monitor.apply(runtime, fail);
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 1);
    assert.equal(hook.requests[0].body.event, 'down');
  });

  test('repeats a maintenance window on its schedule and stops at its until', async () => {
    const hook = await webhook();
    const now = Date.now();
    const DAY = 86400000;
    const monitor = new Monitor(
      {
        mode: 'live',
        pollMs: 5000,
        nodes: [
          {
            id: 'nas-01',
            name: 'nas-01',
            kind: 'server',
            tier: 3,
            check: { type: 'tcp', host: '127.0.0.1', port: 9 },
          },
        ],
        alerts: { webhook: hook.url, quietMs: 0, windowMs: 0 },
        maintenance: [
          {
            id: 'mw-daily',
            start: new Date(now - 60000).toISOString(),
            end: new Date(now + 3540000).toISOString(),
            repeat: 'daily',
            nodes: ['nas-01'],
            note: 'Backups',
          },
        ],
      },
      null,
      {},
    );
    const runtime = monitor.runtimes.get('nas-01');
    const fail = { ok: false, latency: null, error: 'no reply' };
    monitor.apply(runtime, fail);
    monitor.apply(runtime, fail);
    monitor.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 0, 'a page went out during a repeated window');
    const live = monitor.snapshot().maintenance[0];
    assert.equal(live.active, true);
    assert.equal(live.repeat, 'daily');

    // An occurrence that ended an hour ago does not cover now; the next starts in 22 hours and
    // the page owed goes out.
    monitor.setMaintenance([
      {
        id: 'mw-daily',
        start: now - DAY - 2 * 3600000,
        end: now - DAY - 3600000,
        repeat: 'daily',
        nodes: ['nas-01'],
      },
    ]);
    monitor.apply(runtime, fail);
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 1);
    assert.equal(hook.requests[0].body.event, 'down');
    const next = monitor.snapshot().maintenance[0];
    assert.equal(next.active, false);
    assert.equal(next.start, now - 2 * 3600000 + DAY);

    // An occurrence that starts before until runs to its own end; the next start does not count.
    const rule = maintenanceOf([
      {
        id: 'mw-until',
        start: '2026-12-01T02:00:00Z',
        end: '2026-12-01T04:00:00Z',
        repeat: 'daily',
        until: '2026-12-03T02:30:00Z',
      },
    ])[0];
    const running = Date.parse('2026-12-03T02:15:00Z');
    assert.equal(maintenanceActive(rule, running), true);
    assert.equal(maintenanceAt(rule, running).start, Date.parse('2026-12-03T02:00:00Z'));
    assert.equal(maintenanceAt(rule, Date.parse('2026-12-03T04:00:00Z')), null);

    // A repeat whose until has passed has no next occurrence, and a repeat that would overlap
    // itself is not a window the monitor reads.
    const finished = maintenanceOf([
      {
        id: 'mw-done',
        start: now - 2 * DAY,
        end: now - 2 * DAY + 3600000,
        repeat: 'daily',
        until: now - 12 * 3600000,
      },
    ])[0];
    assert.equal(maintenanceAt(finished, now), null);
    assert.equal(maintenanceActive(finished, now), false);
    assert.equal(maintenanceOf([{ start: now, end: now + 3600000, repeat: 'monthly' }]).length, 0);
    assert.equal(maintenanceOf([{ start: now, end: now + DAY, repeat: 'daily' }]).length, 0);
  });

  test('takes downAfter from the file, so a jumpy link can be told to wait longer', async () => {
    const hook = await webhook();
    const monitor = new Monitor(
      {
        mode: 'live',
        pollMs: 5000,
        nodes: [
          {
            id: 'ap-01',
            name: 'ap-01',
            kind: 'client',
            tier: 3,
            check: { type: 'tcp', host: '127.0.0.1', port: 9 },
          },
        ],
        alerts: { webhook: hook.url, quietMs: 0, windowMs: 0, downAfter: 3 },
      },
      null,
      {},
    );
    const runtime = monitor.runtimes.get('ap-01');
    const fail = { ok: false, latency: null, error: 'no reply' };

    monitor.apply(runtime, fail);
    monitor.apply(runtime, fail);
    monitor.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 0, 'two failed checks paged a host set to wait for three');

    monitor.apply(runtime, fail);
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 1);
    assert.equal(hook.requests[0].body.event, 'down');
  });

  test('takes downAfter from a host, overriding the file default', async () => {
    const hook = await webhook();
    const monitor = new Monitor(
      {
        mode: 'live',
        pollMs: 5000,
        nodes: [
          {
            id: 'nas-01',
            name: 'nas-01',
            kind: 'server',
            tier: 3,
            downAfter: 3,
            check: { type: 'tcp', host: '127.0.0.1', port: 9 },
          },
        ],
        alerts: { webhook: hook.url, quietMs: 0, windowMs: 0 },
      },
      null,
      {},
    );
    const runtime = monitor.runtimes.get('nas-01');
    const fail = { ok: false, latency: null, error: 'no reply' };

    monitor.apply(runtime, fail);
    monitor.apply(runtime, fail);
    monitor.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 0, 'two failed checks paged a host set to wait for three');

    monitor.apply(runtime, fail);
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 1);
    assert.equal(hook.requests[0].body.event, 'down');
  });

  // An AP with one device behind it, plus an online host under the same WAN so the unmonitored
  // cloud cannot explain the outage.
  async function behindAp() {
    const hook = await webhook();
    const monitor = new Monitor(
      {
        mode: 'live',
        pollMs: 5000,
        nodes: [
          { id: 'wan', name: 'wan', kind: 'cloud' },
          { id: 'ap-living', name: 'ap-living', kind: 'client', parent: 'wan', check: { type: 'ping', host: '127.0.0.1' } },
          { id: 'tv', name: 'tv', kind: 'client', parent: 'ap-living', check: { type: 'tcp', host: '127.0.0.1', port: 9 } },
          { id: 'nas', name: 'nas', kind: 'server', parent: 'wan', check: { type: 'tcp', host: '127.0.0.1', port: 9 } },
        ],
        alerts: { webhook: hook.url, quietMs: 0, windowMs: 0 },
      },
      null,
      {},
    );
    const ap = monitor.runtimes.get('ap-living');
    const device = monitor.runtimes.get('tv');
    const fail = { ok: false, latency: null, error: 'no reply' };
    const ok = { ok: true, latency: 3, error: null };
    monitor.apply(monitor.runtimes.get('nas'), ok);
    return { hook, monitor, ap, device, fail, ok };
  }

  // A device behind a monitored AP must not page on its own when the AP is the reason it cannot
  // answer: the AP page is the news, and two messages for one outage are noise.
  test('pages the AP once when it and the device behind it fail together', async () => {
    const { hook, monitor, ap, device, fail, ok } = await behindAp();

    monitor.apply(ap, fail);
    monitor.apply(ap, fail);
    monitor.apply(device, fail);
    monitor.apply(device, fail);
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 1);
    await sleep(50);
    assert.equal(hook.requests.length, 1, 'the device behind the AP sent its own page');
    const sent = hook.requests[0].body;
    assert.equal(sent.event, 'down');
    assert.equal(sent.id, 'ap-living');
    assert.match(sent.message, /1 host behind it is down/);
    assert.deepEqual(sent.affects, ['tv']);
    assert.equal(ap.downAlerted, true);
    assert.equal(device.downAlerted, true, 'the device was not covered by the AP page');

    monitor.apply(ap, ok);
    monitor.apply(device, ok);
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 2);
    await sleep(50);
    assert.equal(hook.requests.length, 2, 'the recovery was sent once per host');
    assert.equal(hook.requests[1].body.event, 'up');
    assert.equal(hook.requests[1].body.id, 'ap-living');
    assert.match(hook.requests[1].body.message, /1 host recovered/);
  });

  test('a grouped recovery names the AP only when the AP itself is back', async () => {
    const groupDown = async ({ hook, monitor, ap, device, fail }) => {
      monitor.apply(ap, fail);
      monitor.apply(ap, fail);
      monitor.apply(device, fail);
      monitor.apply(device, fail);
      monitor.flushAlerts();
      await waitFor(() => hook.requests.length === 1);
    };

    // The device recovers first: its own recovery goes out, not "the AP is back".
    const first = await behindAp();
    await groupDown(first);
    first.monitor.apply(first.device, first.ok);
    first.monitor.flushAlerts();
    await waitFor(() => first.hook.requests.length === 2);
    assert.equal(first.hook.requests[1].body.event, 'up');
    assert.equal(first.hook.requests[1].body.id, 'tv');
    first.monitor.apply(first.ap, first.ok);
    first.monitor.flushAlerts();
    await waitFor(() => first.hook.requests.length === 3);
    await sleep(50);
    assert.equal(first.hook.requests.length, 3, 'the AP recovery was sent twice');
    assert.equal(first.hook.requests[2].body.event, 'up');
    assert.equal(first.hook.requests[2].body.id, 'ap-living');
    assert.equal(first.hook.requests[2].body.message, 'ap-living is back');

    // The AP recovers first: the device still down gets its own recovery when it comes back.
    const second = await behindAp();
    await groupDown(second);
    second.monitor.apply(second.ap, second.ok);
    second.monitor.flushAlerts();
    await waitFor(() => second.hook.requests.length === 2);
    assert.equal(second.hook.requests[1].body.event, 'up');
    assert.equal(second.hook.requests[1].body.id, 'ap-living');
    second.monitor.apply(second.device, second.ok);
    second.monitor.flushAlerts();
    await waitFor(() => second.hook.requests.length === 3);
    await sleep(50);
    assert.equal(second.hook.requests.length, 3, 'the AP recovery was sent twice');
    assert.equal(second.hook.requests[2].body.event, 'up');
    assert.equal(second.hook.requests[2].body.id, 'tv');
  });

  test('holds a device page while its parent is down, and pages it if it stays down afterwards', async () => {
    const { hook, monitor, ap, device, fail, ok } = await behindAp();

    monitor.apply(ap, fail);
    monitor.apply(ap, fail);
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 1);
    assert.equal(hook.requests[0].body.id, 'ap-living');

    // The AP's page went out in an earlier window, so the device's own page is held. A device
    // that answers before the window closes leaves no recovery either: nobody was told it was
    // down on its own.
    monitor.apply(device, fail);
    monitor.apply(device, fail);
    monitor.apply(device, ok);
    monitor.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 1, 'the device behind the down AP sent its own page or recovery');
    assert.equal(device.downAlerted, false, 'a held page counted as reported');

    // Still down while the AP is down: held again until the next failed check after the AP is back.
    monitor.apply(device, fail);
    monitor.apply(device, fail);
    monitor.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 1, 'the device paged while the AP was still down');
    monitor.apply(ap, ok);
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 2);
    assert.equal(hook.requests[1].body.event, 'up');
    assert.equal(hook.requests[1].body.id, 'ap-living');
    monitor.apply(device, fail);
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 3);
    assert.equal(hook.requests[2].body.event, 'down');
    assert.equal(hook.requests[2].body.id, 'tv');
  });

  test('a muted parent does not hold the device page', async () => {
    const { hook, monitor, ap, device, fail } = await behindAp();
    monitor.muteNode('ap-living', 30);

    monitor.apply(ap, fail);
    monitor.apply(ap, fail);
    monitor.apply(device, fail);
    monitor.apply(device, fail);
    monitor.flushAlerts();
    await waitFor(() => hook.requests.length === 1);
    await sleep(50);
    assert.equal(hook.requests.length, 1);
    assert.equal(hook.requests[0].body.event, 'down');
    assert.equal(hook.requests[0].body.id, 'tv');
    assert.equal(ap.downAlerted, false, 'the muted AP page was marked as reported');
  });

  // A restart is not a reason to page twice for one outage, and not a reason to answer with a
  // recovery for a page that never went out.
  test('a restart keeps what was already reported about an offline host', async () => {
    const hook = await webhook();
    const config = {
      mode: 'live',
      pollMs: 5000,
      nodes: [
        {
          id: 'nas-01',
          name: 'nas-01',
          kind: 'server',
          tier: 3,
          check: { type: 'tcp', host: '127.0.0.1', port: 9 },
        },
      ],
      alerts: { webhook: hook.url, quietMs: 0, windowMs: 0 },
    };
    const fail = { ok: false, latency: null, error: 'connection refused' };
    const ok = { ok: true, latency: 4, error: null };
    const journal = (downAlerted) => ({
      version: 1,
      nodes: { 'nas-01': { status: 'offline', downAlerted } },
    });

    const reported = new Monitor(config, null, {});
    reported.restore(journal(true));
    const runtime = reported.runtimes.get('nas-01');
    assert.equal(runtime.status, 'offline', 'the journal brought the outage back');
    reported.apply(runtime, fail);
    reported.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 0, 'an outage already reported was paged again');

    reported.apply(runtime, ok);
    reported.flushAlerts();
    await waitFor(() => hook.requests.length === 1);
    assert.equal(hook.requests[0].body.event, 'up');

    const unreported = new Monitor(config, null, {});
    unreported.restore(journal(false));
    const blip = unreported.runtimes.get('nas-01');
    assert.equal(blip.status, 'offline', 'the journal brought the first failed check back');
    unreported.apply(blip, ok);
    unreported.flushAlerts();
    await sleep(50);
    assert.equal(hook.requests.length, 1, 'a recovery was sent for a page nobody got');
  });

  // A page that never left the process — alerts have no channel, the host is muted, or everything
  // is — was not reported, so the recovery after it has nobody to answer.
  test('does not count a page kept from going out by mute or no channel', async () => {
    const hook = await webhook();
    const config = (alerts = {}) => ({
      mode: 'live',
      pollMs: 5000,
      nodes: [
        {
          id: 'nas-01',
          name: 'nas-01',
          kind: 'server',
          tier: 3,
          check: { type: 'tcp', host: '127.0.0.1', port: 9 },
        },
      ],
      alerts: { webhook: hook.url, quietMs: 0, windowMs: 0, ...alerts },
    });
    const fail = { ok: false, latency: null, error: 'connection refused' };
    const ok = { ok: true, latency: 4, error: null };
    // Two failed checks are the page; the flush empties the window without waiting for its timer.
    const page = (monitor) => {
      const runtime = monitor.runtimes.get('nas-01');
      monitor.apply(runtime, fail);
      monitor.apply(runtime, fail);
      monitor.flushAlerts();
      return runtime;
    };

    const hostMuted = new Monitor(config(), null, {});
    hostMuted.muteNode('nas-01', 30);
    const hostRuntime = page(hostMuted);
    assert.equal(hostRuntime.downAlerted, false, 'a muted page was marked as reported');
    hostMuted.apply(hostRuntime, ok);
    hostMuted.flushAlerts();

    const allMuted = new Monitor(config(), null, {});
    allMuted.muteAll(30);
    const allRuntime = page(allMuted);
    assert.equal(allRuntime.downAlerted, false, 'a page under mute all was marked as reported');
    allMuted.apply(allRuntime, ok);
    allMuted.flushAlerts();

    const noChannel = new Monitor(config({ webhook: '' }), null, {});
    const noRuntime = page(noChannel);
    assert.equal(noRuntime.downAlerted, false, 'a page with no channel was marked as reported');
    noChannel.apply(noRuntime, ok);
    noChannel.flushAlerts();

    await sleep(50);
    assert.equal(hook.requests.length, 0, 'a recovery was sent for a page nobody got');
  });

  // A page that was queued before a mute is still dropped when the alert window closes. Nothing
  // left the process, so the outage is not reported and the recovery that follows sends nothing.
  test('does not count a page muted after it entered the alert window', async () => {
    const hook = await webhook();
    const config = {
      mode: 'live',
      pollMs: 5000,
      nodes: [
        {
          id: 'nas-01',
          name: 'nas-01',
          kind: 'server',
          tier: 3,
          check: { type: 'tcp', host: '127.0.0.1', port: 9 },
        },
      ],
      alerts: { webhook: hook.url, quietMs: 0, windowMs: 20 },
    };
    const fail = { ok: false, latency: null, error: 'connection refused' };
    const ok = { ok: true, latency: 4, error: null };

    for (const [mute, unmute] of [
      [(monitor) => monitor.muteNode('nas-01', 30), (monitor) => monitor.muteNode('nas-01', 0)],
      [(monitor) => monitor.muteAll(30), (monitor) => monitor.muteAll(0)],
    ]) {
      const monitor = new Monitor(config, null, {});
      const runtime = monitor.runtimes.get('nas-01');
      monitor.apply(runtime, fail);
      monitor.apply(runtime, fail);
      assert.equal(runtime.downAlerted, false, 'a page waiting for the window was counted');
      assert.equal(monitor.pendingAlerts.length, 1, 'the page was not queued before the mute');
      mute(monitor);
      await waitFor(() => monitor.pendingAlerts.length === 0);
      assert.equal(runtime.downAlerted, false, 'a page dropped at the window was marked reported');
      // Lift the mute first, so a recovery queued by mistake would really go out.
      unmute(monitor);
      monitor.apply(runtime, ok);
      monitor.flushAlerts();
    }
    await sleep(50);
    assert.equal(hook.requests.length, 0, 'a recovery was sent for a page nobody got');

    // The same timing without a mute: the window sends the page, the outage is reported, and the
    // recovery follows it.
    const open = new Monitor(config, null, {});
    const openRuntime = open.runtimes.get('nas-01');
    open.apply(openRuntime, fail);
    open.apply(openRuntime, fail);
    await waitFor(() => openRuntime.downAlerted === true);
    await waitFor(() => hook.requests.length === 1);
    assert.equal(hook.requests[0].body.event, 'down');
    open.apply(openRuntime, ok);
    open.flushAlerts();
    await waitFor(() => hook.requests.length === 2);
    assert.equal(hook.requests[1].body.event, 'up');
  });

  // Email is a second way out, not a replacement: one quiet window covers both, and one channel
  // being down does not silence the other.
  test('alerts the webhook and the mailbox, once between them', async () => {
    const hook = await webhook();
    const relay = await mailbox();
    const alerts = new Alerts({ webhook: hook.url, quietMs: 5000, email: emailBlock(relay.port) }, true);

    assert.equal(alerts.enabled, true);
    assert.equal(alerts.status.email.configured, true);
    assert.equal(alerts.status.email.recipients, 1);

    alerts.notify(alert('down', 'nas-01'));
    alerts.notify(alert('down', 'nas-01')); // the same key, so neither channel repeats it

    await waitFor(() => hook.requests.length === 1 && relay.received.length === 1);
    await sleep(80);
    assert.equal(hook.requests.length, 1);
    assert.equal(relay.received.length, 1, 'one quiet window for both channels');

    const [head] = relay.received[0].message.split('\r\n\r\n');
    assert.match(head, /Subject: \[Netwatch\] nas-01 is down/);
    assert.match(head, /To: ops@lab\.test/);
    assert.match(relay.received[0].message, /nas-01 is not responding/);
  });

  test('keeps emailing while the webhook is failing', async () => {
    const hook = await webhook(() => 500);
    const relay = await mailbox();
    const alerts = new Alerts({ webhook: hook.url, quietMs: 0, email: emailBlock(relay.port) }, true);

    alerts.notify(alert('down', 'nas-01'));
    // The health is written after the last answer is read, so wait for that rather than for the
    // third request to arrive — a slower runner would otherwise assert mid-flight.
    await waitFor(() => hook.requests.length === 3 && relay.received.length === 1);
    await waitFor(() => alerts.status.lastError === 'HTTP 500');
    // The relay has the body before the client has its answer, and the mailbox's health is
    // written after that answer is read, so a slow runner can see the message arrive first.
    await waitFor(() => alerts.status.email.lastDeliveredAt > 0);

    assert.equal(alerts.status.email.lastError, null);
    assert.ok(alerts.status.email.lastDeliveredAt > 0);
    assert.equal(alerts.status.lastError, 'HTTP 500');
  });

  test('records an email failure on its own channel', async () => {
    const relay = await mailbox({ auth: true, authRejects: true });
    const alerts = new Alerts({ email: emailBlock(relay.port, { user: 'netwatch' }) }, true, {
      smtpPassword: 'wrong',
    });

    assert.equal(alerts.enabled, true);
    assert.equal(alerts.status.configured, false, 'no webhook is set');

    const result = await alerts.sendToEmail(alert());
    assert.equal(result.ok, false);
    assert.match(alerts.status.email.lastError, /535/);
    assert.equal(alerts.status.email.failures, 1);
    assert.equal(alerts.status.lastError, null, 'the webhook is untouched');
  });

  test('an address alone is enough to alert, and demo mode still sends nothing', async () => {
    const relay = await mailbox();
    const settings = { email: emailBlock(relay.port) };

    assert.equal(new Alerts(settings, false).enabled, false, 'demo mode delivers nothing');
    assert.equal(new Alerts(settings, true).enabled, true);
  });

  // The dashboard shows this: a webhook that has been failing for a week looks exactly like a
  // webhook with nothing to report unless the last outcome is kept somewhere.
  // An outage that outlives the three quick attempts is not the end of the alert: it waits in a
  // queue that is written down, so the restart that follows costs a delay rather than the page.
  test('queues an alert it could not deliver and sends it after a restart', async () => {
    const hook = await webhook((attempt) => (attempt <= 3 ? 500 : 200));
    const first = new Alerts({ webhook: hook.url, quietMs: 60000 }, true);

    first.notify(alert('down', 'nas-01'));
    await waitFor(() => hook.requests.length === 3);
    await waitFor(() => first.status.queued === 1 && first.pumping === false);
    assert.equal(first.status.queued, 1);
    assert.ok(first.status.oldestQueuedAt > 0);

    // What the journal would hold, and what a restart reads back.
    const saved = JSON.parse(JSON.stringify(first.state));
    assert.equal(saved.quiet.length, 1);
    assert.equal(saved.outbox.length, 1);

    // Demo mode holds the queue rather than delivering it: the alerts were real, the process is
    // not checking anything, and "demo mode sends nothing" stays true.
    const paused = new Alerts({ webhook: hook.url, quietMs: 60000 }, false);
    paused.restore(saved);
    assert.equal(paused.status.queued, 1);
    await paused.pump();
    await sleep(50);
    assert.equal(hook.requests.length, 3, 'nothing is delivered while the process is in demo');

    const second = new Alerts({ webhook: hook.url, quietMs: 60000 }, true);
    second.restore(saved);
    assert.equal(second.status.queued, 1);

    // Due now rather than at the persisted retry time, which is half a minute away.
    for (const entry of second.outbox) entry.nextAt = 0;
    await second.pump();

    await waitFor(() => hook.requests.length === 4);
    assert.equal(second.status.queued, 0);
    assert.equal(hook.requests[3].body.id, 'nas-01');
    assert.equal(hook.requests[3].body.event, 'down');
  });

  test('remembers the quiet window across a restart', async () => {
    const hook = await webhook();
    const first = new Alerts({ webhook: hook.url, quietMs: 60000 }, true);

    first.notify(alert('down', 'nas-01'));
    await waitFor(() => hook.requests.length === 1);

    const second = new Alerts({ webhook: hook.url, quietMs: 60000 }, true);
    second.restore(JSON.parse(JSON.stringify(first.state)));
    second.notify(alert('down', 'nas-01')); // the same host and event, still inside the window
    await sleep(80);

    assert.equal(hook.requests.length, 1, 'a restart does not turn one outage into two pages');
  });

  test('sends to every webhook and queues only the target that failed', async () => {
    const good = await webhook();
    const bad = await webhook(() => 500);
    const alerts = new Alerts(
      {
        quietMs: 0,
        webhooks: [
          { id: 'good', name: 'Good', url: good.url },
          { id: 'bad', name: 'Bad', url: bad.url },
        ],
      },
      true,
    );
    assert.equal(alerts.status.webhooks.length, 2);

    alerts.notify(alert('down', 'nas-01'));
    await waitFor(() => good.requests.length === 1 && bad.requests.length === 3);
    await waitFor(() => alerts.pumping === false && alerts.status.queued === 1);

    assert.deepEqual(alerts.state.outbox[0].channels, { webhooks: ['bad'], email: false });
    assert.match(alerts.status.webhooks.find((target) => target.id === 'bad').lastError, /HTTP 500/);
    assert.equal(alerts.status.webhooks.find((target) => target.id === 'good').lastError, null);
    assert.match(alerts.status.lastError, /^Bad: HTTP 500$/, 'the notice names the failing target');
    assert.equal(good.requests[0].body.event, 'down');

    // Stop the queued retry from outliving the test.
    alerts.outbox = [];
    if (alerts.pumpTimer) clearTimeout(alerts.pumpTimer);
  });

  test('sends each webhook the body its format names, with json as the default', async () => {
    const plain = await webhook();
    const slack = await webhook();
    const discord = await webhook();
    const ntfy = await webhook();
    const gotify = await webhook();
    const alerts = new Alerts(
      {
        quietMs: 0,
        webhooks: [
          { id: 'plain', name: 'Plain', url: plain.url },
          { id: 'slack', name: 'Slack', url: slack.url, format: 'slack' },
          { id: 'discord', name: 'Discord', url: discord.url, format: 'discord' },
          { id: 'ntfy', name: 'ntfy', url: ntfy.url, format: 'ntfy' },
          { id: 'gotify', name: 'Gotify', url: gotify.url, format: 'gotify' },
        ],
      },
      true,
    );
    assert.deepEqual(
      alerts.status.webhooks.map((target) => target.format),
      ['json', 'slack', 'discord', 'ntfy', 'gotify'],
    );

    alerts.notify(alert('down', 'nas-01'));
    const hooks = [plain, slack, discord, ntfy, gotify];
    await waitFor(() => hooks.every((hook) => hook.requests.length === 1));

    // JSON stays the alert object every webhook always got.
    assert.equal(plain.requests[0].headers['content-type'], 'application/json');
    assert.equal(plain.requests[0].body.event, 'down');
    assert.equal(plain.requests[0].body.host, 'nas-01');

    // Slack and Discord are chat messages with the human text.
    assert.equal(slack.requests[0].headers['content-type'], 'application/json');
    assert.match(slack.requests[0].body.text, /^\[Netwatch\] nas-01 is down/);
    assert.match(slack.requests[0].body.text, /nas-01 is not responding/);
    assert.equal(discord.requests[0].headers['content-type'], 'application/json');
    assert.match(discord.requests[0].body.content, /^\[Netwatch\] nas-01 is down/);
    assert.match(discord.requests[0].body.content, /nas-01 is not responding/);

    // ntfy takes a plain body and a Title header; Gotify takes its message form.
    assert.match(ntfy.requests[0].headers['content-type'], /^text\/plain/);
    assert.equal(ntfy.requests[0].headers.title, '[Netwatch] nas-01 is down');
    assert.match(ntfy.requests[0].body, /nas-01 is not responding/);
    assert.equal(gotify.requests[0].body.title, '[Netwatch] nas-01 is down');
    assert.match(gotify.requests[0].body.message, /nas-01 is not responding/);
    assert.equal(gotify.requests[0].body.priority, 5);
  });

  test('refuses an unknown webhook format and keeps the target that was working', async () => {
    const hook = await webhook();
    const alerts = new Alerts(
      { webhooks: [{ id: 'chat', name: 'Chat', url: hook.url, format: 'slack' }] },
      true,
    );

    const problem = alerts.configure({
      webhooks: [{ id: 'chat', name: 'Chat', url: hook.url, format: 'teams' }],
    });

    assert.match(problem, /Webhook format must be one of json, slack, discord, ntfy, gotify/);
    assert.equal(alerts.status.webhooks[0].format, 'slack', 'a refused format changes nothing');
    assert.equal(
      alerts.configure({ webhooks: [{ id: 'chat', name: 'Chat', url: hook.url, format: 'discord' }] }),
      null,
    );
    assert.equal(alerts.status.webhooks[0].format, 'discord');
    assert.equal(
      new Alerts({ webhooks: [{ id: 'x', url: hook.url, format: 'teams' }] }, true).enabled,
      false,
    );
  });

  test('cuts a grouped alert to what Discord and ntfy accept', async () => {
    const discord = await webhook();
    const ntfy = await webhook();
    const alerts = new Alerts(
      {
        quietMs: 0,
        webhooks: [
          { id: 'discord', name: 'Discord', url: discord.url, format: 'discord' },
          { id: 'ntfy', name: 'ntfy', url: ntfy.url, format: 'ntfy' },
        ],
      },
      true,
    );
    const names = Array.from(
      { length: 250 },
      (_, index) => `host-${String(index).padStart(3, '0')}-with-a-long-name`,
    );
    const grouped = { ...alert('down', 'sw'), affects: names };

    alerts.notify(grouped);
    await waitFor(() => discord.requests.length === 1 && ntfy.requests.length === 1);

    assert.ok(discord.requests[0].body.content.length <= 2000);
    assert.ok(discord.requests[0].body.content.endsWith('…'));
    assert.ok(Buffer.byteLength(ntfy.requests[0].body) <= 4096);
    assert.ok(ntfy.requests[0].body.endsWith('…'));
  });

  test('queues only the channel that failed', async () => {
    const hook = await webhook(() => 500);
    const relay = await mailbox();
    const alerts = new Alerts({ webhook: hook.url, quietMs: 0, email: emailBlock(relay.port) }, true);

    alerts.notify(alert('down', 'nas-01'));
    await waitFor(() => relay.received.length === 1 && alerts.status.queued === 1);
    await waitFor(() => alerts.pumping === false);

    assert.deepEqual(alerts.state.outbox[0].channels, { webhooks: ['default'], email: false });
    assert.equal(relay.received.length, 1, 'the mail that got through is not sent again');
  });

  test('gives up on an alert nobody could take within the hour', async () => {
    const hook = await webhook(() => 500);
    const alerts = new Alerts({ webhook: hook.url }, true);

    alerts.notify(alert('down', 'nas-01'));
    await waitFor(() => alerts.status.queued === 1 && alerts.pumping === false);
    const requests = hook.requests.length;

    const [entry] = alerts.outbox;
    entry.firstAt = Date.now() - 3600000 - 1000;
    entry.nextAt = 0;
    await alerts.pump();

    assert.equal(alerts.status.queued, 0);
    assert.equal(alerts.status.dropped, 1);
    assert.equal(hook.requests.length, requests, 'a stale alert is not worth waking anyone for');
  });

  test('lists queued alerts with an id, retries one on request and drops one on request', async () => {
    const hook = await webhook((attempt) => (attempt <= 3 ? 500 : 200));
    const alerts = new Alerts({ webhook: hook.url, quietMs: 0 }, true);

    alerts.notify(alert('down', 'nas-01'));
    await waitFor(() => alerts.status.queued === 1 && alerts.pumping === false);
    const [entry] = alerts.status.queue;
    assert.ok(entry.id, 'a queued alert carries an id the dashboard can address');
    assert.equal(entry.host, 'nas-01');
    assert.equal(entry.event, 'down');
    assert.ok(entry.firstAt > 0);
    assert.ok(entry.nextAt > entry.firstAt);
    assert.deepEqual(entry.channels, { webhooks: ['default'], email: false });
    assert.equal(alerts.state.outbox[0].id, entry.id);

    // Retry makes the entry due now instead of waiting out its backoff, and delivery clears it.
    assert.equal(alerts.retry('missing'), false);
    assert.equal(alerts.drop('missing'), false);
    assert.equal(alerts.retry(entry.id), true);
    await waitFor(() => alerts.status.queued === 0 && hook.requests.length === 4);
    assert.equal(hook.requests[3].body.id, 'nas-01');

    // A dropped entry is gone for good and does not add to the counter for expired alerts.
    const failing = await webhook(() => 500);
    const second = new Alerts({ webhook: failing.url, quietMs: 0 }, true);
    second.notify(alert('up', 'nas-01'));
    await waitFor(() => second.status.queued === 1 && second.pumping === false);
    const requests = failing.requests.length;
    const [queued] = second.status.queue;
    assert.equal(second.drop(queued.id), true);
    assert.equal(second.status.queued, 0);
    assert.equal(second.status.dropped, 0);
    await second.pump();
    await sleep(50);
    assert.equal(failing.requests.length, requests, 'a dropped alert is never sent again');
  });

  // The point of writing it down: the process that raised the alert is not the one that has to
  // deliver it.
  test('an undelivered alert outlives the monitor it was raised in', async () => {
    const hook = await webhook(() => 500);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netwatch-alert-journal-'));
    const file = path.join(dir, 'journal.json');
    const config = {
      mode: 'live',
      pollMs: 5000,
      nodes: [{ id: 'a', name: 'a', kind: 'server', tier: 3 }],
      alerts: { webhook: hook.url, quietMs: 60000 },
    };

    try {
      const first = new Monitor(config, new Journal(file), {});
      first.alerts.notify(alert('down', 'a'));
      await waitFor(() => first.alerts.status.queued === 1 && first.alerts.pumping === false);
      first.persist(true);

      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(saved.alerts.outbox.length, 1);
      assert.ok(saved.alerts.outbox[0].id);
      assert.equal(saved.alerts.quiet.length, 1);

      const second = new Monitor(config, new Journal(file), {});
      assert.equal(second.alerts.status.queued, 1, 'the queue came back with the counters');
      assert.equal(second.alerts.status.queue[0].id, saved.alerts.outbox[0].id, 'and the same id');
      assert.equal(second.alerts.lastSent.size, 1, 'and so did the quiet window');

      second.alerts.outbox = [];
      if (second.alerts.pumpTimer) clearTimeout(second.alerts.pumpTimer);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('records a failed delivery, and clears it once one gets through', async () => {
    const hook = await webhook((attempt) => (attempt <= 3 ? 500 : 200));
    const alerts = new Alerts({ webhook: hook.url }, true);

    const failed = await alerts.sendToWebhook(alert());
    assert.equal(failed.ok, false);
    assert.equal(alerts.status.failures, 1);
    assert.equal(alerts.status.lastError, 'HTTP 500');
    assert.ok(alerts.status.lastErrorAt > 0);
    assert.equal(alerts.status.lastDeliveredAt, null);

    const ok = await alerts.sendToWebhook(alert('up'));
    assert.equal(ok.ok, true);
    assert.equal(alerts.status.failures, 0);
    assert.equal(alerts.status.lastError, null);
    assert.equal(alerts.status.lastErrorAt, null);
    assert.ok(alerts.status.lastDeliveredAt > 0);
  });
});
