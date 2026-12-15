'use strict';

const http = require('node:http');
const https = require('node:https');
const { readEmailSettings, sendMail } = require('./smtp');

const MAX_ATTEMPTS = 3;
// Delay before the second and third attempt.
const RETRY_DELAYS = [500, 1500];
const POST_TIMEOUT_MS = 5000;
const DEFAULT_QUIET_MS = 60000;
const MAX_QUIET_MS = 86400000;
// An alert that could not be handed over waits here instead of being dropped: a relay that
// restarts for a minute should cost a delay, not the page. The schedule is deliberately slower
// than the per-attempt retries inside each channel, and the whole queue expires after an hour,
// because a "host is down" from this morning is not worth waking anyone for.
const OUTBOX_MAX = 50;
const OUTBOX_TTL_MS = 3600000;
const OUTBOX_DELAYS = [30000, 120000, 300000, 900000];
// A quiet entry only means anything while its window is open; the cap stops a topology that
// churns through hundreds of hosts from turning the journal into a phone book.
const QUIET_KEEP = 500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());

function quietOf(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_QUIET_MS;
  return Math.min(MAX_QUIET_MS, Math.round(n));
}

// Delivery health for one channel. A webhook that 401s once is a typo; one that 401s for a week
// is a monitor nobody is listening to, so the last outcome is kept where the dashboard can show it.
function health() {
  return { lastDeliveredAt: null, lastError: null, lastErrorAt: null, failures: 0 };
}

// Posts a small JSON body to a webhook and sends the same alert by email, keeping each kind of
// alert per host to one per quiet period. Delivery retries briefly, but checks never wait on it.
class Alerts {
  constructor(config, live, env = {}) {
    const settings = config || {};
    this.quietMs = quietOf(settings.quietMs);
    this.lastSent = new Map();
    this.outbox = [];
    this.dropped = 0;
    this.pumpTimer = null;
    this.pumping = false;
    this.onChange = () => {};
    this.target = null;
    // Demo mode keeps the targets and only refuses to deliver: switching to live from the
    // dashboard has to start sending without a restart, and no secret leaves this object.
    this.live = Boolean(live);
    this.webhookHealth = health();
    this.emailHealth = health();
    this.smtpPassword = typeof env.smtpPassword === 'string' ? env.smtpPassword : '';
    this.mail = null;

    const url = typeof settings.webhook === 'string' ? settings.webhook.trim() : '';
    if (url) {
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('only http and https webhooks are supported');
        }
        this.target = parsed;
      } catch (err) {
        console.error(`netwatch: alerts disabled — ${err.message}`);
      }
    }

    // Email settings are validated by --check too; this is what keeps a monitor that was started
    // by hand from believing it will deliver when it will not.
    const { settings: mail, problems } = readEmailSettings(settings.email, this.smtpPassword);
    if (problems.length) console.error(`netwatch: email alerts disabled — ${problems[0]}`);
    else this.mail = mail;

    if ((this.target || this.mail) && !this.live) {
      console.error('netwatch: alerts configured but ignored in demo mode');
    }
  }

  get enabled() {
    return this.live && (this.target !== null || this.mail !== null);
  }

  // The dashboard sets the webhook without ever reading it back, so this is the one way in.
  // Nothing changes unless the new value is usable, so a rejected save leaves a working
  // webhook in place rather than switching alerting off as a side effect.
  configure(settings) {
    const quietMs = quietOf(settings.quietMs);
    const url = typeof settings.webhook === 'string' ? settings.webhook.trim() : '';
    let target = null;
    if (url) {
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('Only http and https webhooks are supported');
        }
        target = parsed;
      } catch (err) {
        return err.message;
      }
    }
    this.quietMs = quietMs;
    this.target = target;
    return null;
  }

  // Email is a file thing — the address list and the relay belong in network.json and the
  // password in the environment — so a reload adopts the block whole instead of one field at a
  // time. A block that does not validate leaves the working one in place.
  setEmail(settings) {
    const { settings: mail, problems } = readEmailSettings(settings, this.smtpPassword);
    if (problems.length) return problems[0];
    this.mail = mail;
    return null;
  }

  // Demo mode simulates every check, so delivering from it would page people about made-up
  // outages; a mode switch turns delivery back on for the checks that are now real.
  setLive(live) {
    this.live = Boolean(live);
    // A queue that came back with the journal is still owed to someone, but "demo mode delivers
    // nothing" has to keep being true: it waits here until the checks are real again.
    if (this.live) this.pump();
  }

  // What a restart has to remember: which alerts are still owed, and which quiet windows are
  // still open. A host that flapped just before a restart must not page again because the
  // process forgot when it last spoke.
  get state() {
    const at = Date.now();
    const quiet = [];
    for (const [key, when] of this.lastSent) {
      if (at - when < this.quietMs) quiet.push([key, when]);
    }
    return {
      quiet,
      outbox: this.outbox.map((entry) => ({ ...entry, channels: { ...entry.channels } })),
    };
  }

  restore(state) {
    if (!state || typeof state !== 'object') return;
    const at = Date.now();
    this.lastSent = new Map();
    for (const entry of Array.isArray(state.quiet) ? state.quiet : []) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [key, when] = entry;
      if (typeof key !== 'string' || !Number.isFinite(when)) continue;
      if (at - when >= this.quietMs) continue;
      if (this.lastSent.size >= QUIET_KEEP) break;
      this.lastSent.set(key, when);
    }

    const queued = [];
    for (const entry of Array.isArray(state.outbox) ? state.outbox : []) {
      if (!entry || typeof entry !== 'object') continue;
      if (!entry.payload || typeof entry.payload !== 'object') continue;
      const channels = entry.channels || {};
      const webhook = channels.webhook === true;
      const email = channels.email === true;
      if (!webhook && !email) continue;
      queued.push({
        payload: entry.payload,
        channels: { webhook, email },
        attempts: Number.isFinite(entry.attempts) ? Math.max(0, Math.floor(entry.attempts)) : 0,
        firstAt: Number.isFinite(entry.firstAt) ? entry.firstAt : at,
        nextAt: Number.isFinite(entry.nextAt) ? entry.nextAt : at,
      });
    }
    this.outbox = queued.slice(-OUTBOX_MAX);
    this.schedule();
  }

  get status() {
    return {
      enabled: this.enabled,
      // Whether a URL is stored, which is not the same as delivering: demo mode has one and
      // still sends nothing. The URL itself is deliberately absent — reads are unauthenticated.
      configured: this.target !== null,
      quietMs: this.quietMs,
      // Alerts the monitor still owes someone: a number that is only honest if it survives the
      // process that went down mid-outage.
      queued: this.outbox.length,
      oldestQueuedAt: this.outbox.length ? this.outbox[0].firstAt : null,
      dropped: this.dropped,
      ...this.webhookHealth,
      // The addresses are absent for the same reason, and the password is never anywhere near
      // this object's output.
      email: {
        configured: this.mail !== null,
        recipients: this.mail ? this.mail.to.length : 0,
        // The block as configured, so the dashboard can show and edit it. None of this is a
        // secret: the password is the one field that never reaches this object.
        host: this.mail ? this.mail.host : '',
        port: this.mail ? this.mail.port : null,
        tls: this.mail ? this.mail.tls : 'starttls',
        from: this.mail ? this.mail.from : '',
        to: this.mail ? this.mail.to.slice() : [],
        user: this.mail ? this.mail.user : '',
        hasPassword: Boolean(this.smtpPassword),
        ...this.emailHealth,
      },
    };
  }

  // The answer says whether the alert was accepted for delivery: a missing channel, demo mode, or
  // a quiet window that already covered this host and event leaves nothing to send.
  notify(alert) {
    if (!this.enabled) return false;
    const at = Date.now();
    const key = `${alert.id}:${alert.event}`;
    const last = this.lastSent.get(key);
    if (last != null && at - last < this.quietMs) return false;
    // A host dropped from the config never comes back to clear its entry, so anything past the
    // quiet period goes now: an entry that old allows an alert exactly as no entry does.
    for (const [seen, when] of this.lastSent) {
      if (at - when >= this.quietMs) this.lastSent.delete(seen);
    }
    this.lastSent.set(key, at);
    this.deliver({ ...alert, at: new Date(at).toISOString() });
    return true;
  }

  // Only called once the caller has checked that a channel is configured. Both are tried, so a
  // test button cannot say "sent" while the other way out is broken.
  async test() {
    const payload = {
      event: 'test',
      id: 'netwatch',
      host: 'netwatch',
      address: '',
      status: 'online',
      message: 'Test alert from netwatch — this is only a test',
      error: null,
      latency: null,
      at: new Date().toISOString(),
    };
    const webhook = this.target ? await this.sendToWebhook(payload) : null;
    const email = this.mail ? await this.sendToEmail(payload) : null;
    const ran = [webhook, email].filter(Boolean);
    return { ok: ran.length > 0 && ran.every((result) => result.ok), webhook, email };
  }

  // Checks never wait on delivery, but an alert is not dropped either: it goes into a short
  // outbox that is written to the journal, and is tried again until an hour has passed. The two
  // channels are independent, so one being down does not silence the other.
  deliver(payload) {
    const channels = { webhook: this.target !== null, email: this.mail !== null };
    if (!channels.webhook && !channels.email) return;

    const at = Date.now();
    this.outbox.push({ payload, channels, attempts: 0, firstAt: at, nextAt: at });
    if (this.outbox.length > OUTBOX_MAX) {
      this.outbox.shift();
      this.dropped += 1;
      console.error(`netwatch: the alert queue is full — dropped the oldest of ${OUTBOX_MAX}`);
    }
    // Immediately, not on the next journal debounce: a restart is the failure this queue is for.
    this.onChange(true);
    this.pump();
  }

  // One pass over the entries that are due. Serial on purpose — a queue that wakes up after an
  // outage has nothing to gain from firing everything at once at a relay that just came back.
  async pump() {
    if (!this.live || this.pumping) return;
    this.pumping = true;
    try {
      for (const entry of [...this.outbox]) {
        if (entry.nextAt > Date.now()) continue;
        await this.attempt(entry);
      }
    } finally {
      this.pumping = false;
      this.schedule();
      this.onChange(false);
    }
  }

  async attempt(entry) {
    const at = Date.now();
    if (at - entry.firstAt >= OUTBOX_TTL_MS) {
      this.remove(entry);
      this.dropped += 1;
      console.error(
        `netwatch: gave up on an alert queued ${Math.round((at - entry.firstAt) / 1000)}s ago`,
      );
      this.onChange(true);
      return;
    }

    let webhookError = null;
    let emailError = null;

    if (entry.channels.webhook) {
      if (!this.target) entry.channels.webhook = false;
      else {
        const result = await this.sendToWebhook(entry.payload);
        if (result.ok) entry.channels.webhook = false;
        else webhookError = result.error;
      }
    }
    if (entry.channels.email) {
      if (!this.mail) entry.channels.email = false;
      else {
        const result = await this.sendToEmail(entry.payload);
        // A server that already had the message in its hands is never asked again: a retry there
        // is a second page for one outage.
        if (result.ok) entry.channels.email = false;
        else if (result.retryable === false) entry.channels.email = false;
        else emailError = result.error;
      }
    }

    if (!entry.channels.webhook && !entry.channels.email) {
      this.remove(entry);
      this.onChange(true);
      return;
    }

    if (entry.attempts === 0) {
      const parts = [
        webhookError ? `webhook: ${webhookError}` : null,
        emailError ? `email: ${emailError}` : null,
      ].filter(Boolean);
      if (parts.length) {
        console.error(`netwatch: alert not delivered yet (${parts.join('; ')}) — queued, retrying`);
      }
    }

    entry.attempts += 1;
    const delay = OUTBOX_DELAYS[Math.min(entry.attempts - 1, OUTBOX_DELAYS.length - 1)];
    entry.nextAt = at + delay;
    this.onChange(false);
  }

  schedule() {
    if (this.pumpTimer || !this.outbox.length) return;
    const next = Math.min(...this.outbox.map((entry) => entry.nextAt));
    this.pumpTimer = setTimeout(
      () => {
        this.pumpTimer = null;
        this.pump();
      },
      Math.max(1000, next - Date.now()),
    );
    this.pumpTimer.unref();
  }

  remove(entry) {
    const index = this.outbox.indexOf(entry);
    if (index >= 0) this.outbox.splice(index, 1);
  }

  async sendToWebhook(payload) {
    let reason = '';
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      if (attempt) await sleep(RETRY_DELAYS[attempt - 1]);
      const result = await this.post(payload);
      if (result.ok) {
        this.webhookHealth = { lastDeliveredAt: Date.now(), lastError: null, lastErrorAt: null, failures: 0 };
        return result;
      }
      reason = result.error;
    }
    // A delivery that got this far was tried three times; anything that failed stays on record
    // until one succeeds, so "alerts are failing" survives a quiet period with no alerts.
    this.webhookHealth.failures += 1;
    this.webhookHealth.lastError = reason;
    this.webhookHealth.lastErrorAt = Date.now();
    return { ok: false, error: reason, failures: this.webhookHealth.failures };
  }

  async sendToEmail(payload) {
    const mail = this.messageFor(payload);
    let result = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      if (attempt) await sleep(RETRY_DELAYS[attempt - 1]);
      result = await sendMail(this.mail, mail);
      // A message the server already had in its hands must not go twice: that is how one outage
      // turns into two pages.
      if (result.ok || result.retryable === false) break;
    }

    if (result.ok) {
      this.emailHealth = { lastDeliveredAt: Date.now(), lastError: null, lastErrorAt: null, failures: 0 };
      if (result.rejected.length) {
        const names = result.rejected.map((entry) => entry.address).join(', ');
        console.error(`netwatch: email not delivered to ${names} — ${result.rejected[0].error}`);
      }
      return result;
    }

    this.emailHealth.failures += 1;
    this.emailHealth.lastError = result.error;
    this.emailHealth.lastErrorAt = Date.now();
    // retryable travels with the failure: the outbox must not re-send a message a server has
    // already taken, and must not give up on one it never got.
    return {
      ok: false,
      error: result.error,
      retryable: result.retryable !== false,
      failures: this.emailHealth.failures,
    };
  }

  // What an operator reads on a phone: which host, what it said, and when. No JSON.
  messageFor(alert) {
    const labels = {
      down: 'is down',
      up: 'is back',
      degraded: 'has been slow',
      recovered: 'is responding normally again',
      test: 'test alert',
      blind: 'has gone blind',
    };
    const host = alert.host || alert.id || 'netwatch';
    const subject = alert.event === 'test' ? `${host} test alert` : `${host} ${labels[alert.event] || alert.event}`;
    const lines = [alert.message || subject];
    const facts = [
      ['host', alert.host],
      ['address', alert.address],
      ['status', alert.status],
      ['error', alert.error],
      ['latency', alert.latency == null ? null : `${alert.latency} ms`],
      ['affects', Array.isArray(alert.affects) && alert.affects.length ? alert.affects.join(', ') : null],
      ['at', alert.at],
    ];
    for (const [key, value] of facts) if (value) lines.push(`${key}: ${value}`);
    lines.push('', 'Sent by netwatch.');
    return { subject: `[Netwatch] ${subject}`, text: lines.join('\n') };
  }

  post(payload) {
    return new Promise((resolve) => {
      const body = JSON.stringify(payload);
      const transport = this.target.protocol === 'https:' ? https : http;
      const req = transport.request(
        this.target,
        {
          method: 'POST',
          timeout: POST_TIMEOUT_MS,
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            'user-agent': 'netwatch/1.0',
          },
        },
        (res) => {
          res.resume();
          if (res.statusCode < 300) resolve({ ok: true, status: res.statusCode });
          else resolve({ ok: false, error: `HTTP ${res.statusCode}` });
        },
      );
      req.on('timeout', () => req.destroy(new Error('timed out')));
      req.on('error', (err) => resolve({ ok: false, error: err.code || err.message || 'request failed' }));
      req.end(body);
    });
  }
}

module.exports = { Alerts };
