'use strict';

const http = require('node:http');
const https = require('node:https');

// The external heartbeat is a small GET on a timer: a dead-man's switch outside this process.
// If the host loses power, the process is killed or the network path to the heartbeat service
// breaks, the requests stop and that service raises its own alert. It is deliberately not an
// alert channel and not part of the outbox: a queued or delayed heartbeat would say "alive"
// after the silence it is meant to expose.
const DEFAULT_EVERY_MS = 300000;
// Five minutes is the default. Half a minute catches a quick outage without turning the
// heartbeat service into a load test; a day is the longest interval that is still a heartbeat.
const MIN_EVERY_MS = 30000;
const MAX_EVERY_MS = 86400000;
const PING_TIMEOUT_MS = 5000;
const URL_PROBLEM = 'heartbeat.url must be an http or https URL';
const EVERY_PROBLEM = `heartbeat.everyMs must be a whole number of milliseconds from ${MIN_EVERY_MS} to ${MAX_EVERY_MS}`;

function validEveryMs(value) {
  return Number.isInteger(value) && value >= MIN_EVERY_MS && value <= MAX_EVERY_MS;
}

// A heartbeat URL is usually a bearer token in a path. Only http and https are usable, and an
// empty value means "no heartbeat" rather than a broken one.
function parseHeartbeatUrl(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol === 'http:' || url.protocol === 'https:') return url;
  } catch {
    // Reported as an invalid URL by the caller.
  }
  return null;
}

// The complaint --check reports for a heartbeat block, or null when the block is usable.
function heartbeatProblem(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return '"heartbeat" must be an object with url and everyMs';
  }
  if (value.url != null) {
    if (typeof value.url !== 'string') return URL_PROBLEM;
    if (value.url.trim() && !parseHeartbeatUrl(value.url)) return URL_PROBLEM;
  }
  if (value.everyMs != null && !validEveryMs(value.everyMs)) return EVERY_PROBLEM;
  return null;
}

// Delivery health for the one URL. A failed heartbeat is not retried, but its last outcome stays
// where the dashboard can show it.
function health() {
  return { lastSentAt: null, lastError: null, lastErrorAt: null, failures: 0 };
}

// The effective settings after env override: NETWATCH_HEARTBEAT supplies the URL, while the
// file may still supply the interval. The URL itself never enters state or a log line.
function resolve(settings, envUrl) {
  const raw = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {};
  let everyMs = DEFAULT_EVERY_MS;
  if (raw.everyMs != null) {
    everyMs = raw.everyMs;
    if (!validEveryMs(everyMs)) return { error: EVERY_PROBLEM };
  }

  let source = envUrl;
  if (!source) {
    if (typeof raw.url === 'string') source = raw.url.trim();
    else if (raw.url != null) return { error: URL_PROBLEM };
  }
  if (!source) return { url: null, everyMs };
  const url = parseHeartbeatUrl(source);
  if (!url) return { error: URL_PROBLEM };
  return { url, everyMs };
}

function pingUrl(url) {
  return new Promise((resolve) => {
    const transport = url.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = transport.request(
      url,
      {
        method: 'GET',
        timeout: PING_TIMEOUT_MS,
        headers: { 'user-agent': 'netwatch/1.0', accept: '*/*' },
      },
      (res) => {
        res.resume();
        res.on('error', (err) => finish({ ok: false, error: err.code || err.message || 'response failed' }));
        if (res.statusCode >= 200 && res.statusCode < 300) {
          finish({ ok: true, status: res.statusCode });
        } else {
          finish({ ok: false, error: `HTTP ${res.statusCode}` });
        }
      },
    );
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', (err) => finish({ ok: false, error: err.code || err.message || 'request failed' }));
    req.end();
  });
}

class Heartbeat {
  constructor(settings, env = {}) {
    // The env URL outranks the file, exactly like NETWATCH_WEBHOOK. It is kept beside the
    // settings, never inside config, so a save cannot write a secret into network.json.
    this.envUrl = typeof env.url === 'string' ? env.url.trim() : '';
    this.onChange = () => {};
    this.started = false;
    this.generation = 0;
    this.timer = null;
    this.url = null;
    this.everyMs = DEFAULT_EVERY_MS;
    Object.assign(this, health());

    const problem = this.configure(settings);
    if (problem) console.error(`netwatch: heartbeat disabled — ${problem}`);
  }

  // What the dashboard and /api/state may see. The URL is absent for the same reason a webhook
  // URL is: it often carries a token, and reads are open unless NETWATCH_TOKEN or
  // NETWATCH_READ_TOKEN is set.
  get status() {
    return {
      configured: Boolean(this.url),
      locked: Boolean(this.envUrl),
      everyMs: this.everyMs,
      lastSentAt: this.lastSentAt,
      lastError: this.lastError,
      lastErrorAt: this.lastErrorAt,
      failures: this.failures,
    };
  }

  // A dashboard save or a reload changes the settings of a running monitor. Nothing changes
  // unless the new values are usable, so a rejected save leaves the working heartbeat in place.
  configure(settings) {
    const result = resolve(settings, this.envUrl);
    if (result.error) return result.error;
    const before = this.url ? this.url.href : '';
    const after = result.url ? result.url.href : '';
    const changed = before !== after || this.everyMs !== result.everyMs;
    if (!changed) return null;

    // A new URL is a different service, so its history starts clean. An interval change is not.
    if (before !== after) Object.assign(this, health());
    this.url = result.url;
    this.everyMs = result.everyMs;
    if (this.started) this.restart();
    return null;
  }

  // The timer is unref'd: it runs while the server is alive and never holds a test process open.
  start() {
    if (this.started) return;
    this.started = true;
    this.restart();
  }

  stop() {
    this.started = false;
    this.generation += 1;
    this.clearTimer();
  }

  clearTimer() {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  // A generation number makes a settings change win over a request that was already in flight:
  // the old completion must not schedule a second timer on top of the new one.
  restart() {
    this.clearTimer();
    this.generation += 1;
    if (this.started && this.url) this.schedule(0, this.generation);
  }

  schedule(delay, generation) {
    if (!this.started || !this.url || generation !== this.generation) return;
    this.timer = setTimeout(async () => {
      this.timer = null;
      if (generation !== this.generation) return;
      // Send one request and then wait the full interval. A missed heartbeat is the external
      // service's signal, so a failure here is recorded, not retried into a false "alive".
      await this.ping();
      if (this.started && this.url && generation === this.generation) this.schedule(this.everyMs, generation);
    }, delay);
    this.timer.unref();
  }

  async ping() {
    if (!this.url) return { ok: false, error: 'no heartbeat URL is set' };
    const result = await pingUrl(this.url);
    const at = Date.now();
    if (result.ok) {
      this.lastSentAt = at;
      this.lastError = null;
      this.lastErrorAt = null;
      this.failures = 0;
    } else {
      this.failures += 1;
      this.lastError = result.error;
      this.lastErrorAt = at;
      if (this.failures === 1) console.error(`netwatch: heartbeat not sent — ${result.error}`);
    }
    this.onChange();
    return result;
  }
}

module.exports = {
  Heartbeat,
  DEFAULT_EVERY_MS,
  MIN_EVERY_MS,
  MAX_EVERY_MS,
  validEveryMs,
  parseHeartbeatUrl,
  heartbeatProblem,
};
