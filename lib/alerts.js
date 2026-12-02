'use strict';

const http = require('node:http');
const https = require('node:https');

const POST_TIMEOUT_MS = 5000;
const DEFAULT_QUIET_MS = 60000;
const MAX_QUIET_MS = 86400000;

function quietOf(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_QUIET_MS;
  return Math.min(MAX_QUIET_MS, Math.round(n));
}

// Posts a small JSON body to a webhook, keeping each kind of alert per host to one per quiet period.
// A flapping host therefore still reports its recovery instead of going silent.
class Alerts {
  constructor(config, live) {
    const settings = config || {};
    this.quietMs = quietOf(settings.quietMs);
    this.lastSent = new Map();
    this.target = null;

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

    if (!live) {
      console.error('netwatch: alerts configured but ignored in demo mode');
      this.target = null;
    }
  }

  get enabled() {
    return this.target !== null;
  }

  notify(alert) {
    if (!this.target) return;
    const at = Date.now();
    const key = `${alert.id}:${alert.event}`;
    const last = this.lastSent.get(key);
    if (last != null && at - last < this.quietMs) return;
    this.lastSent.set(key, at);
    this.post({ ...alert, at: new Date(at).toISOString() });
  }

  post(payload) {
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
        if (res.statusCode >= 300) {
          console.error(`netwatch: webhook answered HTTP ${res.statusCode}`);
        }
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => console.error(`netwatch: webhook failed — ${err.code || err.message}`));
    req.end(body);
  }
}

module.exports = { Alerts };
