'use strict';

const http = require('node:http');
const https = require('node:https');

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

// Posts a small JSON body to a webhook, keeping each kind of alert per host to one per
// quiet period. Delivery retries briefly, but checks never wait on it.
class Alerts {
  constructor(config, live) {
    const settings = config || {};
    this.quietMs = quietOf(settings.quietMs);
    this.lastSent = new Map();
    this.target = null;
    // Demo mode keeps the target and only refuses to deliver: switching to live from the
    // dashboard has to start sending without a restart, and the URL never leaves this object.
    this.live = Boolean(live);
    // Delivery health. A webhook that 401s once is a typo; one that 401s for a week is a monitor
    // nobody is listening to, so the last outcome is kept where the dashboard can show it.
    this.lastDeliveredAt = null;
    this.lastError = null;
    this.lastErrorAt = null;
    this.failures = 0;

    const url = typeof settings.webhook === 'string' ? settings.webhook.trim() : '';
    if (!url) return;

    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('only http and https webhooks are supported');
      }
      this.target = parsed;
    } catch (err) {
      console.error(`netwatch: alerts disabled — ${err.message}`);
      return;
    }

    if (!this.live) console.error('netwatch: alerts configured but ignored in demo mode');
  }

  get enabled() {
    return this.live && this.target !== null;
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
          throw new Error('only http and https webhooks are supported');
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
      lastDeliveredAt: this.lastDeliveredAt,
      lastError: this.lastError,
      lastErrorAt: this.lastErrorAt,
      failures: this.failures,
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

  // Only called once the caller has checked that a webhook is configured.
  async test() {
    return this.send({
      event: 'test',
      id: 'netwatch',
      host: 'netwatch',
      address: '',
      status: 'online',
      message: 'Test alert from netwatch — this is only a test',
      error: null,
      latency: null,
      at: new Date().toISOString(),
    });
  }

  // Fire and forget: the final failure is logged, and nothing above ever waits for it.
  deliver(payload) {
    this.send(payload).then((result) => {
      if (!result.ok) {
        console.error(`netwatch: webhook failed after ${MAX_ATTEMPTS} attempts — ${result.error}`);
      }
    });
  }

  async send(payload) {
    let reason = '';
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      if (attempt) await sleep(RETRY_DELAYS[attempt - 1]);
      const result = await this.post(payload);
      if (result.ok) {
        this.lastDeliveredAt = Date.now();
        this.lastError = null;
        this.lastErrorAt = null;
        this.failures = 0;
        return result;
      }
      reason = result.error;
    }
    // A delivery that got this far was tried three times; anything that failed stays on record
    // until one succeeds, so "alerts are failing" survives a quiet period with no alerts.
    this.failures += 1;
    this.lastError = reason;
    this.lastErrorAt = Date.now();
    return { ok: false, error: reason, failures: this.failures };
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
