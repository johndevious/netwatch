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
  }

  get status() {
    return {
      enabled: this.enabled,
      // Whether a URL is stored, which is not the same as delivering: demo mode has one and
      // still sends nothing. The URL itself is deliberately absent — reads are unauthenticated.
      configured: this.target !== null,
      quietMs: this.quietMs,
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

  notify(alert) {
    if (!this.enabled) return;
    const at = Date.now();
    const key = `${alert.id}:${alert.event}`;
    const last = this.lastSent.get(key);
    if (last != null && at - last < this.quietMs) return;
    // A host dropped from the config never comes back to clear its entry, so anything past the
    // quiet period goes now: an entry that old allows an alert exactly as no entry does.
    for (const [seen, when] of this.lastSent) {
      if (at - when >= this.quietMs) this.lastSent.delete(seen);
    }
    this.lastSent.set(key, at);
    this.deliver({ ...alert, at: new Date(at).toISOString() });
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

  // Fire and forget: the final failure is logged, and nothing above ever waits for it. The two
  // channels are independent, so one being down does not silence the other.
  deliver(payload) {
    if (this.target) {
      this.sendToWebhook(payload).then((result) => {
        if (!result.ok) {
          console.error(`netwatch: webhook failed after ${MAX_ATTEMPTS} attempts — ${result.error}`);
        }
      });
    }
    if (this.mail) {
      this.sendToEmail(payload).then((result) => {
        if (!result.ok) console.error(`netwatch: email alert failed — ${result.error}`);
      });
    }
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
    return { ok: false, error: result.error, failures: this.emailHealth.failures };
  }

  // What an operator reads on a phone: which host, what it said, and when. No JSON.
  messageFor(alert) {
    const labels = { down: 'is down', up: 'is back', test: 'test alert', blind: 'has gone blind' };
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
