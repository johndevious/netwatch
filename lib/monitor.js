'use strict';

const net = require('node:net');
const httpMod = require('node:http');
const httpsMod = require('node:https');
const dnsMod = require('node:dns');
const { execFile } = require('node:child_process');
const { snmpGet, valueText } = require('./snmp');
const { Alerts } = require('./alerts');
const { Heartbeat } = require('./heartbeat');
const { buildIndex, planGroups } = require('./rollup');

const MAX_HISTORY = 120;
const MAX_EVENTS = 200;
const SLOW_DEFAULT = 90;
// A certificate inside this many days of expiry is a known outage; the host still answers.
const TLS_WARN_DAYS = 14;
// A whole rack of hosts must not all connect in the same instant.
const MAX_IN_FLIGHT = 32;
// One retry keeps a single dropped packet from raising a false alarm.
const RETRY_DELAY_MS = 300;
const SNMP_OIDS = {
  descr: '1.3.6.1.2.1.1.1.0',
  uptime: '1.3.6.1.2.1.1.3.0',
  name: '1.3.6.1.2.1.1.5.0',
};
// Rolling buckets: 288 five-minute windows keep exactly a day of history. The same counts and
// latency are also kept in hourly buckets for 30 days, so the weekly figure and the slow hours
// outlive the daily one.
const BUCKET_MS = 300000;
const BUCKET_COUNT = 288;
const BUCKETS_IN_SNAPSHOT = 40;
const HOUR_MS = 3600000;
const HOUR_COUNT = 24 * 30;
const WEEK_HOURS = 24 * 7;
// How much of a response body an expect.contains check may read before giving up on it.
const MAX_EXPECT_BODY = 65536;

const round1 = (value) => Math.round(value * 10) / 10;
const percentage = (checks, fails) => (checks ? round1((1 - fails / checks) * 100) : null);
const bucketLatency = (bucket) => (bucket.msCount ? round1(bucket.msSum / bucket.msCount) : null);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Drops the windows that slid out of a rolling range before a new one is added.
function pruneRolling(buckets, width, count) {
  const oldest = Math.floor(Date.now() / width) - count + 1;
  for (const key of buckets.keys()) {
    if (key < oldest) buckets.delete(key);
  }
}

// Both rolling maps hold the same fields, and the journal stores each bucket as one flat row.
function packBuckets(buckets) {
  return [...buckets].map(([key, bucket]) => [
    key,
    bucket.checks,
    bucket.fails,
    bucket.msSum,
    bucket.msCount,
  ]);
}

function unpackBuckets(buckets, rows) {
  for (const [key, checks, fails, msSum, msCount] of rows || []) {
    buckets.set(Number(key), {
      checks: Number(checks) || 0,
      fails: Number(fails) || 0,
      msSum: Number(msSum) || 0,
      msCount: Number(msCount) || 0,
    });
  }
}

// How long a host has to stay slow before that is worth a message of its own. Long enough that
// a single bad sample or a backup running at the wrong time is not one.
const DEFAULT_DEGRADED_MS = 900000;
// How many checks in a row a host has to fail before a `down` message goes out. One failed check is
// a dropped answer as often as it is an outage, and a page about a host that answers the next check
// is the one people learn to ignore.
const DEFAULT_DOWN_AFTER = 2;
const MAX_DOWN_AFTER = 10;
// A reminder while a host stays down is off by default, and when set it waits at least a minute
// and at most a week: shorter is a page per poll, longer is the same as no reminder at all.
const MIN_REPEAT_MS = 60000;
const MAX_REPEAT_MS = 604800000;

function repeatOf(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(Math.min(MAX_REPEAT_MS, Math.max(MIN_REPEAT_MS, n)));
}

const DAY_MS = 86400000;
const WEEK_MS = 7 * DAY_MS;

// A repeat is one of two calendar-like periods; a longer rule would need a calendar library, and
// two cover the planned work a maintenance window is scheduled for.
function maintenancePeriod(repeat) {
  if (repeat === 'daily') return DAY_MS;
  if (repeat === 'weekly') return WEEK_MS;
  return 0;
}

// Maintenance windows come from the file as ISO times and from the dashboard as the same; they
// live in memory as milliseconds. A window without a target list covers every host. A repeating
// window keeps the length of its first occurrence from `start` to `end` and starts again every
// period; `until` stops new occurrences from starting. A window that repeats must be shorter than
// its period, or it would overlap the next occurrence.
function maintenanceOf(value) {
  if (!Array.isArray(value)) return [];
  const windows = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const start = typeof raw.start === 'number' ? raw.start : Date.parse(raw.start);
    const end = typeof raw.end === 'number' ? raw.end : Date.parse(raw.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const repeat = raw.repeat == null || raw.repeat === '' ? null : raw.repeat;
    const period = repeat ? maintenancePeriod(repeat) : 0;
    if (repeat && (!period || end - start >= period)) continue;
    let until = null;
    if (repeat && raw.until != null && raw.until !== '') {
      until = typeof raw.until === 'number' ? raw.until : Date.parse(raw.until);
      if (!Number.isFinite(until) || until <= start) continue;
    }
    const nodes = Array.isArray(raw.nodes)
      ? raw.nodes.filter((id) => typeof id === 'string' && id)
      : null;
    const window = {
      id: typeof raw.id === 'string' && raw.id ? raw.id : `mw-${windows.length + 1}`,
      start,
      end,
      nodes: nodes && nodes.length ? nodes : null,
      note: typeof raw.note === 'string' ? raw.note : '',
    };
    if (repeat) {
      window.repeat = repeat;
      if (until != null) window.until = until;
    }
    windows.push(window);
  }
  return windows.sort((a, b) => a.start - b.start);
}

// The occurrence running at `now`, or the next one when none is running; null when the window is
// over. The dashboard lists this occurrence, so a repeating window shows the time that matters.
// An occurrence that starts at or after `until` does not count.
function maintenanceAt(window, now) {
  const period = maintenancePeriod(window.repeat);
  if (!period) return window.end > now ? { start: window.start, end: window.end } : null;
  if (now < window.start) return { start: window.start, end: window.end };
  const duration = window.end - window.start;
  let start = window.start + Math.floor((now - window.start) / period) * period;
  if (now >= start + duration) start += period;
  if (window.until != null && start >= window.until) return null;
  return { start, end: start + duration };
}

// Whether a window covers `now`: its one occurrence, or one of a repeat's occurrences. A window
// still to start has an occurrence but does not cover anything yet.
function maintenanceActive(window, now) {
  const slot = maintenanceAt(window, now);
  return slot !== null && slot.start <= now && now < slot.end;
}

function fmtMs(value) {
  return value == null ? 'no latency' : `${Math.round(value)} ms`;
}

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function describeError(err) {
  if (!err) return 'unknown error';
  const messages = {
    ECONNREFUSED: 'connection refused',
    ECONNRESET: 'connection reset',
    ETIMEDOUT: 'connection timed out',
    EHOSTUNREACH: 'host unreachable',
    ENETUNREACH: 'network unreachable',
    ENOTFOUND: 'host not found',
    EAI_AGAIN: 'DNS lookup failed',
    EPIPE: 'connection closed',
    CERT_HAS_EXPIRED: 'TLS certificate expired',
  };
  if (err.code && messages[err.code]) return messages[err.code];
  return err.message || String(err);
}

// A certificate is a date, and a check that only fails on the day it expires says nothing anyone
// can still act on. Days stay signed, so one that has already expired reads negative.
function tlsDaysLeft(cert) {
  const validTo = cert && cert.valid_to;
  if (!validTo) return null;
  const at = Date.parse(validTo);
  if (!Number.isFinite(at)) return null;
  return Math.round((at - Date.now()) / 86400000);
}

// The words a page uses for a certificate's date; days may be zero or negative.
function tlsExpiryText(days) {
  if (days === 0) return 'expires today';
  const count = Math.abs(days);
  const span = `${count} ${count === 1 ? 'day' : 'days'}`;
  return days < 0 ? `expired ${span} ago` : `expires in ${span}`;
}

function describeDnsError(err) {
  const known = {
    ENOTFOUND: 'name not found',
    ENODATA: 'no address for that name',
    ETIMEOUT: 'nameserver did not answer',
    ECONNREFUSED: 'nameserver refused the query',
    ESERVFAIL: 'nameserver failed the query',
  };
  if (err && known[err.code]) return known[err.code];
  return describeError(err);
}

function tcpCheck(check, timeoutMs) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    let settled = false;
    const socket = net.connect({ host: check.host, port: Number(check.port) });

    const finish = (ok, error) => {
      if (settled) return;
      settled = true;
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      socket.destroy();
      resolve({ ok, latency: ok ? round1(ms) : null, error: error || null });
    };

    socket.setTimeout(timeoutMs, () => finish(false, `timed out after ${timeoutMs} ms`));
    socket.once('connect', () => finish(true, null));
    socket.once('error', (err) => finish(false, describeError(err)));
  });
}

function httpCheck(check, timeoutMs) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(check.url || `http://${check.host}${check.port ? `:${check.port}` : ''}${check.path || '/'}`);
    } catch {
      resolve({ ok: false, latency: null, error: 'invalid URL' });
      return;
    }

    const started = process.hrtime.bigint();
    const transport = url.protocol === 'https:' ? httpsMod : httpMod;
    const expect = check.expect || {};
    const wantsBody = typeof expect.contains === 'string' && expect.contains !== '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    // A status under 400 is liveness; `expect` asks whether the service is actually well.
    const judge = (status, ms, body, metrics) => {
      let error = null;
      if (status >= 400) error = `HTTP ${status}`;
      else if (expect.status != null && status !== expect.status) {
        error = `HTTP ${status}, expected ${expect.status}`;
      } else if (wantsBody && !body.includes(expect.contains)) {
        error = `body does not contain "${expect.contains}"`;
      }
      finish({ ok: !error, latency: error ? null : round1(ms), error, metrics: metrics || null });
    };

    const req = transport.request(
      url,
      {
        timeout: timeoutMs,
        rejectUnauthorized: check.insecure !== true,
        headers: { 'user-agent': 'netwatch/1.0', accept: '*/*' },
      },
      (res) => {
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        // The handshake already carries the certificate; keeping its expiry turns a page on the
        // day it breaks into a warning while there is still time to renew.
        const days = url.protocol === 'https:' ? tlsDaysLeft(res.socket && res.socket.getPeerCertificate()) : null;
        const metrics = days == null ? null : { tlsDaysLeft: days };
        if (!wantsBody) {
          res.resume();
          judge(res.statusCode, ms, '', metrics);
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          if (size >= MAX_EXPECT_BODY) return;
          // A single chunk can be larger than the cap; keeping it whole would make the cap a
          // check on the count of chunks instead of on the bytes read.
          const room = MAX_EXPECT_BODY - size;
          chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
          size += Math.min(chunk.length, room);
        });
        res.on('end', () => judge(res.statusCode, ms, Buffer.concat(chunks).toString('utf8'), metrics));
        res.on('error', (err) => finish({ ok: false, latency: null, error: describeError(err) }));
      },
    );

    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', (err) => finish({ ok: false, latency: null, error: describeError(err) }));
    req.end();
  });
}

// A `dns` check asks a nameserver for a name — the host's own resolver unless `server` names one,
// which is what catches a Pi-hole that still accepts a connection but no longer answers.
function dnsCheck(check, timeoutMs) {
  return new Promise((resolve) => {
    const resolver = new dnsMod.promises.Resolver();
    if (check.server) {
      try {
        resolver.setServers([String(check.server)]);
      } catch {
        resolve({ ok: false, latency: null, error: 'invalid nameserver' });
        return;
      }
    }

    const started = process.hrtime.bigint();
    let settled = false;
    const finish = (ok, error, latency) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, latency: ok ? round1(latency) : null, error: error || null });
    };
    const timer = setTimeout(() => finish(false, `timed out after ${timeoutMs} ms`), timeoutMs);
    timer.unref();

    resolver.resolve4(String(check.host)).then(
      (addresses) => {
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        const want = check.expect == null ? '' : String(check.expect);
        if (!addresses.length) return finish(false, 'no address for that name');
        if (want && !addresses.includes(want)) {
          return finish(false, `resolved ${addresses.join(', ')} instead of ${want}`);
        }
        return finish(true, null, ms);
      },
      (err) => finish(false, describeDnsError(err)),
    );
  });
}

function pingArgs(host, timeoutMs) {
  if (process.platform === 'win32') return ['-n', '1', '-w', String(timeoutMs), host];
  if (process.platform === 'darwin') return ['-c', '1', '-W', String(timeoutMs), host];
  return ['-c', '1', '-W', String(Math.max(1, Math.ceil(timeoutMs / 1000))), host];
}

function parsePingOutput(output) {
  const match = output.match(/time[=<]\s*([\d.]+)\s*ms/i);
  return match ? Number(match[1]) : null;
}

function describePingFailure(output) {
  if (/cap_net_raw|Operation not permitted|cannot create socket/i.test(output)) {
    return 'ping needs cap_net_raw (try --cap-add=NET_RAW)';
  }
  if (/Unknown host|Name or service not known|could not find host|nodename nor servname/i.test(output)) {
    return 'host not found';
  }
  if (/Destination (Host|Net) Unreachable|Host is down/i.test(output)) return 'host unreachable';
  if (/100(\.0)?% packet loss|no answer yet|Request timed out|timed out/i.test(output)) return 'no reply';
  const line = String(output)
    .split('\n')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .pop();
  return line ? line.slice(0, 90) : 'no reply';
}

function pingCheck(check, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      'ping',
      pingArgs(String(check.host), timeoutMs),
      { timeout: timeoutMs + 2000, windowsHide: true },
      (err, stdout, stderr) => {
        const output = `${stdout || ''}\n${stderr || ''}`;
        // A reply always carries a TTL; failures (timeouts, unreachable) never do.
        if (!err && /\bttl\b/i.test(output)) {
          const latency = parsePingOutput(output);
          resolve({ ok: true, latency: latency != null ? round1(latency) : null, error: null });
          return;
        }
        resolve({
          ok: false,
          latency: null,
          error: err && err.code === 'ENOENT' ? 'ping command not found' : describePingFailure(output),
        });
      },
    );
  });
}

function seedOf(text) {
  let hash = 2166136261;
  for (let i = 0; i < String(text).length; i += 1) {
    hash ^= String(text).charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 4294967295;
}

// Simulated checks so the dashboard can be explored without touching a real network.
function simulate(node, at) {
  const check = node.check || {};
  const preset = check.demo || {};
  const seed = seedOf(node.id);
  const metrics =
    check.type === 'snmp'
      ? {
          sysName: preset.sysName || null,
          sysDescr: preset.sysDescr || null,
          sysUptime: Math.round(86400 * (3 + seed * 40) + ((at / 1000) % 86400)),
        }
      : Number.isFinite(preset.tlsDaysLeft)
        ? { tlsDaysLeft: preset.tlsDaysLeft }
        : null;

  const outage = Number.isFinite(preset.outage) ? preset.outage : 0;
  const phase = (at / 1000 + seed * 120) % 120;
  if (outage > 0 && phase < outage) {
    return { ok: false, latency: null, error: 'no route to host (simulated)' };
  }

  const roll = Math.random();
  if (roll < 0.008) {
    return { ok: false, latency: null, error: 'connection timed out (simulated)' };
  }

  const base = Number.isFinite(preset.base) ? preset.base : 4 + seed * 18;
  const latency = base * (0.82 + Math.random() * 0.5) * (roll > 0.965 ? 3.4 : 1);
  return { ok: true, latency: round1(latency), error: null, metrics };
}

function checkKind(check) {
  if (!check) return null;
  return check.type || (check.url ? 'http' : 'tcp');
}

// A check's own OIDs: each label maps to an OID string, or to { oid, above } when the value has a
// limit. The shape was checked at load; this accepts what it can and leaves the rest out.
function extraOids(check) {
  const map = check && check.oids;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
  const entries = [];
  for (const [label, spec] of Object.entries(map)) {
    if (typeof spec === 'string') entries.push({ label, oid: spec, above: null });
    else if (spec && typeof spec === 'object' && !Array.isArray(spec) && typeof spec.oid === 'string') {
      entries.push({ label, oid: spec.oid, above: Number.isFinite(spec.above) ? spec.above : null });
    }
  }
  return entries;
}

function addressOf(node) {
  const check = node.check;
  if (!check) return '';
  // A URL with no path still carries its slash — https://192.168.4.5/ — and on a card
  // "192.168.4.5/" reads as an address cut off before a prefix length, not as a URL.
  if (check.url) return check.url.replace(/^https?:\/\//i, '').replace(/\/$/, '');
  if (check.type === 'dns') return check.server ? `${check.host} @ ${check.server}` : String(check.host);
  if (check.host) return check.port ? `${check.host}:${check.port}` : check.host;
  return '';
}

class Monitor {
  constructor(config, journal, env = {}) {
    this.config = config || {};
    this.journal = journal || null;
    this.mode = this.config.mode === 'live' ? 'live' : 'demo';
    this.pollMs = clamp(this.config.pollMs, 1000, 60000, 5000);
    this.timeoutMs = clamp(this.config.timeoutMs, 200, 30000, 3000);
    this.startedAt = Date.now();
    this.runtimes = new Map();
    // Probes in flight, and the ones waiting for a slot: a big topology must not open one
    // socket per host at the same instant.
    this.inFlight = 0;
    this.waiting = [];
    this.events = [];
    this.eventSeq = 1;
    this.onChange = () => {};
    this.restoredChecks = 0;
    // Env overrides live beside this.config, never inside it, so saving an edit cannot write
    // a secret into the file.
    this.defaultCommunity = env.community || 'public';
    // The SMTP password never enters the config object, only the alerting target that uses it.
    this.smtpPassword = env.smtpPassword || '';
    this.alerts = new Alerts(this.config.alerts, this.mode === 'live', {
      smtpPassword: this.smtpPassword,
      webhook: env.webhook || '',
      webhookFormat: env.webhookFormat || '',
    });
    // The heartbeat runs in both modes: it reports that this process is alive and checking, not
    // that the hosts are up. Its URL can carry a token, so an env override stays beside the
    // config instead of being written into it.
    this.heartbeat = new Heartbeat(this.config.heartbeat, { url: env.heartbeat || '' });
    this.heartbeat.onChange = () => this.onChange();
    // A queued alert is flushed to disk as soon as it is queued, because the restart this queue
    // exists for is not going to wait for the journal's five-second debounce.
    this.alerts.onChange = (urgent) => this.persist(urgent);
    this.alertWindowMs = clamp((this.config.alerts || {}).windowMs, 0, 30000, this.interval);
    this.degradedMs = clamp((this.config.alerts || {}).degradedMs, 0, 86400000, DEFAULT_DEGRADED_MS);
    this.downAfter = clamp((this.config.alerts || {}).downAfter, 1, MAX_DOWN_AFTER, DEFAULT_DOWN_AFTER);
    this.repeatMs = repeatOf((this.config.alerts || {}).repeatMs);
    this.maintenance = maintenanceOf(this.config.maintenance);
    this.pendingAlerts = [];
    this.alertTimer = null;
    this.alertGroups = new Map();
    this.mutedUntil = null;
    // When the last check finished, and whether a silent-stretch alert has already gone out for
    // the current one. A wedged loop leaves the process running and the state unchanged, so this
    // is the only thing that distinguishes "nothing changed" from "nothing is happening".
    this.lastCheckAt = null;
    this.blindAlertedAt = null;
    this.blindMs = Math.max(this.interval * 5, 60000);

    for (const node of this.config.nodes || []) this.register(node);
    if (this.journal) this.restore(this.journal.load());
    const restored = this.restoredChecks ? ` · restored ${this.restoredChecks} checks` : '';
    this.log('system', null, `Monitoring started in ${this.mode} mode${restored}`);
  }

  // Uptime counters, last known status and the event log come back from the journal.
  restore(saved) {
    if (!saved) return;
    // A journal from a newer build is not one this version can read; saying so is better than
    // starting with no history and no explanation.
    if (saved.version !== 1) {
      this.log('system', null, `Ignored a journal in version ${JSON.stringify(saved.version)}`);
      return;
    }

    this.mutedUntil = Number.isFinite(saved.mutedUntil) ? saved.mutedUntil : null;
    const nodes = saved.nodes || {};
    for (const runtime of this.runtimes.values()) {
      const entry = nodes[runtime.node.id];
      if (!entry) continue;
      runtime.checks = Number(entry.checks) || 0;
      runtime.fails = Number(entry.fails) || 0;
      runtime.latency = Number.isFinite(entry.latency) ? entry.latency : null;
      if (runtime.check && ['online', 'degraded', 'offline'].includes(entry.status)) {
        runtime.status = entry.status;
      }
      // The page that went out before the restart is not sent again, and the recovery still is.
      runtime.downAlerted = runtime.status === 'offline' && entry.downAlerted === true;
      // A journal from before reminders existed has no timestamp: count the next reminder from
      // the restart instead of holding it back forever.
      runtime.downAlertedAt = runtime.downAlerted
        ? Number.isFinite(entry.downAlertedAt)
          ? entry.downAlertedAt
          : Date.now()
        : null;
      // A certificate warning already reported is not sent again after a restart; the renewal
      // is still answered.
      runtime.certAlerted = entry.certAlerted === true;
      runtime.mutedUntil = Number.isFinite(entry.mutedUntil) ? entry.mutedUntil : null;
      unpackBuckets(runtime.buckets, entry.buckets);
      pruneRolling(runtime.buckets, BUCKET_MS, BUCKET_COUNT);
      if (Array.isArray(entry.hours)) {
        unpackBuckets(runtime.hours, entry.hours);
      } else {
        // A journal from before hourly buckets still holds the last day in five-minute ones, so
        // the week starts with that day rather than with nothing.
        for (const [key, bucket] of runtime.buckets) {
          const hour = Math.floor((key * BUCKET_MS) / HOUR_MS);
          const rolled = runtime.hours.get(hour) || { checks: 0, fails: 0, msSum: 0, msCount: 0 };
          rolled.checks += bucket.checks;
          rolled.fails += bucket.fails;
          rolled.msSum += bucket.msSum;
          rolled.msCount += bucket.msCount;
          runtime.hours.set(hour, rolled);
        }
      }
      pruneRolling(runtime.hours, HOUR_MS, HOUR_COUNT);
      this.restoredChecks += runtime.checks;
    }

    if (Array.isArray(saved.events)) {
      this.events = saved.events.slice(0, MAX_EVENTS);
      this.eventSeq = this.events.reduce((max, event) => Math.max(max, Number(event.id) || 0), 0) + 1;
    }

    // The queue and the quiet windows come back after a restart: the pages that were owed are
    // still owed, and the ones already sent are not sent again.
    this.alerts.restore(saved.alerts);
  }

  // `urgent` skips the debounce; only a change to what the monitor owes someone uses it.
  persist(urgent = false) {
    if (!this.journal) return;
    const nodes = {};
    for (const runtime of this.runtimes.values()) {
      if (!runtime.check) continue;
      nodes[runtime.node.id] = {
        status: runtime.status,
        // Whether the outage behind that status was reported, so a restart neither pages for it
        // again nor sends a recovery nobody was told about.
        downAlerted: runtime.downAlerted,
        downAlertedAt: runtime.downAlertedAt,
        certAlerted: runtime.certAlerted,
        checks: runtime.checks,
        fails: runtime.fails,
        latency: runtime.latency,
        mutedUntil: runtime.mutedUntil,
        buckets: packBuckets(runtime.buckets),
        hours: packBuckets(runtime.hours),
      };
    }
    this.journal.save({
      version: 1,
      savedAt: Date.now(),
      mutedUntil: this.mutedUntil,
      alerts: this.alerts.state,
      nodes,
      events: this.events,
    });
    if (urgent) this.journal.flush();
  }

  // Rolling buckets keep latency and availability on disk across restarts.
  record(runtime, at, result) {
    this.addToBuckets(runtime.buckets, Math.floor(at / BUCKET_MS), result, BUCKET_MS, BUCKET_COUNT);
    this.addToBuckets(runtime.hours, Math.floor(at / HOUR_MS), result, HOUR_MS, HOUR_COUNT);
  }

  addToBuckets(buckets, key, result, width, count) {
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { checks: 0, fails: 0, msSum: 0, msCount: 0 };
      buckets.set(key, bucket);
      // Nothing goes stale until the clock moves into a new bucket.
      pruneRolling(buckets, width, count);
    }
    bucket.checks += 1;
    if (!result.ok) bucket.fails += 1;
    if (result.latency != null) {
      bucket.msSum += result.latency;
      bucket.msCount += 1;
    }
  }

  dailyUptime(runtime) {
    let checks = 0;
    let fails = 0;
    for (const bucket of runtime.buckets.values()) {
      checks += bucket.checks;
      fails += bucket.fails;
    }
    return percentage(checks, fails);
  }

  hourlyUptime(runtime, hours) {
    const oldest = Math.floor(Date.now() / HOUR_MS) - hours + 1;
    let checks = 0;
    let fails = 0;
    for (const [key, bucket] of runtime.hours) {
      if (key < oldest) continue;
      checks += bucket.checks;
      fails += bucket.fails;
    }
    return percentage(checks, fails);
  }

  // Every hourly bucket kept for one host, oldest first, as
  // [start, checks, fails, average latency].
  hourlyHistory(id) {
    const runtime = this.runtimes.get(id);
    if (!runtime) return [];
    return [...runtime.hours.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([key, bucket]) => [key * HOUR_MS, bucket.checks, bucket.fails, bucketLatency(bucket)]);
  }

  // The threshold the history view marks slow hours against.
  slowMsOf(id) {
    const runtime = this.runtimes.get(id);
    return runtime ? runtime.slowMs : null;
  }

  // Bucket averages only, because that is all the sparkline needs.
  recentLatency(runtime) {
    const keys = [...runtime.buckets.keys()].sort((a, b) => a - b).slice(-BUCKETS_IN_SNAPSHOT);
    return keys.map((key) => [key * BUCKET_MS, bucketLatency(runtime.buckets.get(key))]);
  }

  get interval() {
    return this.mode === 'demo' ? Math.min(this.pollMs, 2500) : this.pollMs;
  }

  register(node) {
    if (!node || !node.id) return null;
    const runtime = {
      node,
      check: node.check || null,
      status: node.check ? 'unknown' : 'infra',
      latency: null,
      error: null,
      // When this host's own reading was taken. The monitor's lastCheckAt says a check finished
      // somewhere; a card needs to know how old its own value is.
      lastCheckAt: null,
      // When this host last answered. A failed check leaves the last values in place, so their age
      // is the age of the last answer, not of the last attempt.
      lastOkAt: null,
      metrics: null,
      history: [],
      buckets: new Map(),
      hours: new Map(),
      mutedUntil: null,
      checks: 0,
      fails: 0,
      slowMs: Number(node.check && node.check.slowMs) || SLOW_DEFAULT,
      // When the current slow or over-limit stretch began, and whether it has already been
      // reported.
      degradedSince: null,
      degradedAlerted: false,
      // Whether the certificate inside its warning window was already reported.
      certAlerted: false,
      // How many of this host's checks in a row have failed, and whether the outage they add up to
      // was reported. A page waits for `downAfter` of them, so one bad answer is not an outage,
      // and nothing is reported until the alert window hands the page to a channel.
      failStreak: 0,
      downAlerted: false,
      // When the last down page for this host left, so a reminder counts from it and a restart
      // does not send one early.
      downAlertedAt: null,
    };
    this.runtimes.set(node.id, runtime);
    return runtime;
  }

  start() {
    for (const runtime of this.runtimes.values()) {
      if (runtime.check) this.schedule(runtime, 120 + Math.random() * 700);
    }
    this.watchBlindness();
    // The heartbeat is not started here; settle() starts it after the first check finishes.
  }

  // A reload cannot switch modes, but the loop's timings are numbers a running monitor can
  // adopt: the hosts keep their counters and real hosts start over on the new interval. The
  // alert window and the silence budget follow the interval, so they are recomputed here.
  reconfigure(next) {
    const pollMs = clamp(next.pollMs, 1000, 60000, 5000);
    const timeoutMs = clamp(next.timeoutMs, 200, 30000, 3000);
    if (pollMs === this.pollMs && timeoutMs === this.timeoutMs) return false;

    this.pollMs = pollMs;
    this.timeoutMs = timeoutMs;
    this.alertWindowMs = clamp((next.alerts || {}).windowMs, 0, 30000, this.interval);
    this.blindMs = Math.max(this.interval * 5, 60000);
    for (const runtime of this.runtimes.values()) {
      if (!runtime.check) continue;
      if (runtime.timer) {
        clearTimeout(runtime.timer);
        runtime.timer = null;
      }
      // Soon, not after a new interval: an operator watching a reload should see it take.
      this.schedule(runtime, 50);
    }
    if (this.blindTimer) {
      clearInterval(this.blindTimer);
      this.blindTimer = null;
    }
    this.watchBlindness();
    this.log('system', null, `Now polling every ${pollMs} ms with a ${timeoutMs} ms timeout`);
    return true;
  }

  // A mode switch is adopted while the loop runs, because a dashboard that can only leave demo by
  // editing a file and restarting is one people leave in demo. The numbers a simulation invented
  // are not evidence about real hosts, so every host starts over instead of carrying them across.
  setMode(next) {
    const mode = next === 'live' ? 'live' : 'demo';
    if (mode === this.mode) return false;
    this.mode = mode;
    this.alerts.setLive(mode === 'live');

    if (this.alertTimer) {
      clearTimeout(this.alertTimer);
      this.alertTimer = null;
    }
    this.pendingAlerts = [];
    this.alertGroups.clear();
    this.lastCheckAt = null;
    this.blindAlertedAt = null;

    for (const runtime of this.runtimes.values()) {
      if (runtime.timer) {
        clearTimeout(runtime.timer);
        runtime.timer = null;
      }
      runtime.status = runtime.check ? 'unknown' : 'infra';
      runtime.latency = null;
      runtime.error = null;
      runtime.lastCheckAt = null;
      runtime.lastOkAt = null;
      runtime.metrics = null;
      runtime.history = [];
      runtime.buckets = new Map();
      runtime.hours = new Map();
      runtime.checks = 0;
      runtime.fails = 0;
      // Numbers a simulation invented say nothing about how long a real host has been slow or
      // over a limit.
      runtime.degradedSince = null;
      runtime.degradedAlerted = false;
      runtime.certAlerted = false;
      runtime.failStreak = 0;
      runtime.downAlerted = false;
      runtime.downAlertedAt = null;
      // Soon, not after a new interval: the switch should be visible as soon as it is made.
      if (runtime.check) this.schedule(runtime, 50);
    }

    // The demo loop runs fast, so the silence budget and the alert window follow the new interval.
    this.alertWindowMs = clamp((this.config.alerts || {}).windowMs, 0, 30000, this.interval);
    this.blindMs = Math.max(this.interval * 5, 60000);
    if (this.blindTimer) {
      clearInterval(this.blindTimer);
      this.blindTimer = null;
    }
    this.watchBlindness();
    this.log('system', null, `Switched to ${mode} mode`);
    this.persist();
    this.onChange();
    return true;
  }

  // Both the dashboard and a reload change the alert settings of a running monitor. The window
  // is derived from the interval, so it is recomputed here rather than only at startup.
  configureAlerts(settings) {
    const problem = this.alerts.configure(settings || {});
    if (problem) return problem;
    this.alertWindowMs = clamp((settings || {}).windowMs, 0, 30000, this.interval);
    this.degradedMs = clamp((settings || {}).degradedMs, 0, 86400000, DEFAULT_DEGRADED_MS);
    this.downAfter = clamp((settings || {}).downAfter, 1, MAX_DOWN_AFTER, DEFAULT_DOWN_AFTER);
    this.repeatMs = repeatOf((settings || {}).repeatMs);
    return null;
  }

  // Scheduled maintenance is part of the config, so a reload and a dashboard change both replace
  // the whole list. An active window silences pages the same way a mute does, but it is planned
  // in advance and expires on its own at the end time.
  setMaintenance(list) {
    this.maintenance = maintenanceOf(list);
  }

  // Email is configured in the file, so a reload is how it changes; the dashboard has no field
  // for it because the address list is not a secret but the password must never be one.
  configureEmail(settings) {
    return this.alerts.setEmail(settings);
  }

  // The external heartbeat is independent of the alert channels, so a reload or a dashboard
  // save can change it without touching the webhook or email settings.
  configureHeartbeat(settings) {
    return this.heartbeat.configure(settings || null);
  }

  // At most MAX_IN_FLIGHT probes at once. A slot is handed straight to the next waiter, so a
  // burst drains in order instead of all firing at once when the first ones finish.
  async acquire() {
    if (this.inFlight < MAX_IN_FLIGHT) {
      this.inFlight += 1;
      return;
    }
    await new Promise((resolve) => this.waiting.push(resolve));
  }

  release() {
    const next = this.waiting.shift();
    if (next) next();
    else this.inFlight -= 1;
  }

  // Alerting on "no check has completed" catches the failure that looks like success: the unit
  // is active, the dashboard keeps its last picture, and no host ever changes state.
  watchBlindness() {
    if (!this.alerts.enabled) return;
    this.blindTimer = setInterval(() => this.checkBlindness(), Math.max(this.interval, 15000));
    this.blindTimer.unref();
  }

  checkBlindness() {
    if (this.blindAlertedAt != null) return;
    if (this.mutedUntil > Date.now()) return;
    // A monitor that never finished its first check is as blind as one that stopped, so the
    // baseline is the start when nothing has completed yet — a wedged boot owes the same alert.
    const silent = Date.now() - (this.lastCheckAt || this.startedAt);
    if (silent < this.blindMs) return;

    this.blindAlertedAt = Date.now();
    const seconds = Math.round(silent / 1000);
    this.log('system', null, `${this.lastCheckAt ? 'No' : 'Not one'} check has completed for ${seconds}s`);
    this.alerts.notify({
      event: 'blind',
      id: 'netwatch',
      host: 'netwatch',
      address: '',
      status: 'unknown',
      latency: null,
      message: `netwatch has completed no check for ${seconds}s — it is running but not watching`,
      error: null,
      at: new Date().toISOString(),
    });
  }

  schedule(runtime, delay) {
    runtime.timer = setTimeout(async () => {
      runtime.timer = null;
      if (!this.runtimes.has(runtime.node.id)) return;
      await this.run(runtime);
      if (this.runtimes.has(runtime.node.id)) {
        this.schedule(runtime, this.interval + Math.random() * 350);
      }
    }, Math.max(0, delay));
  }

  async run(runtime) {
    await this.acquire();
    try {
      let result;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (attempt > 0) await sleep(RETRY_DELAY_MS);
        try {
          result = this.mode === 'demo' ? simulate(runtime.node, Date.now()) : await this.check(runtime);
        } catch (err) {
          result = { ok: false, latency: null, error: describeError(err) };
        }
        if (result.ok) break;
      }
      this.settle(runtime, result);
    } finally {
      this.release();
    }
  }

  settle(runtime, result) {
    if (!this.runtimes.has(runtime.node.id)) return;
    this.lastCheckAt = Date.now();
    // Checks are moving again, so the next silence is a new one and worth alerting about.
    this.blindAlertedAt = null;
    this.apply(runtime, result);
    this.persist();
    this.onChange();
    // The first heartbeat goes out only after one check has finished. A crash loop that dies
    // before it ever watches a host must not keep the outside service happy.
    this.heartbeat.start();
  }

  check(runtime) {
    const check = runtime.check || {};
    const type = check.type || (check.url ? 'http' : 'tcp');
    if (type === 'http') return httpCheck(check, this.timeoutMs);
    if (type === 'dns') return dnsCheck(check, this.timeoutMs);
    if (type === 'ping') return pingCheck(check, this.timeoutMs);
    if (type === 'snmp') return this.snmpCheck(check);
    return tcpCheck(check, this.timeoutMs);
  }

  async snmpCheck(check) {
    // A check's own OIDs ride in the same GET as the three fixed ones.
    const extra = extraOids(check);
    const result = await snmpGet({
      host: check.host,
      port: Number(check.port) || 161,
      community: check.community || this.defaultCommunity,
      version: check.version,
      oids: [SNMP_OIDS.uptime, SNMP_OIDS.name, SNMP_OIDS.descr, ...extra.map((entry) => entry.oid)],
      timeoutMs: this.timeoutMs,
    });
    if (!result.ok) return { ok: false, latency: null, error: result.error };

    const ticks = result.values[SNMP_OIDS.uptime];
    const sysName = result.values[SNMP_OIDS.name];
    const sysDescr = result.values[SNMP_OIDS.descr];
    const metrics = {
      sysUptime: Number.isFinite(ticks) ? Math.round(ticks / 100) : null,
      sysName: typeof sysName === 'string' ? sysName : null,
      sysDescr: typeof sysDescr === 'string' ? sysDescr : null,
    };
    if (extra.length) {
      metrics.extra = extra.map(({ label, oid, above }) => {
        const value = result.values[oid];
        // A counter can be larger than a Number can hold exactly; it is still far above any
        // limit an operator would set.
        const number = typeof value === 'bigint' ? Number(value) : value;
        const over =
          above != null && typeof number === 'number' && Number.isFinite(number) && number > above;
        // The OID rides with the value, so a page can tell a reading's own answer from the one its
        // label had before it was pointed at another OID.
        return { label, oid, value: valueText(value), ...(above != null ? { above, over } : {}) };
      });
    }
    return { ok: true, latency: result.latency, metrics };
  }

  apply(runtime, result) {
    const at = Date.now();
    // A certificate that expires within tlsWarnDays is a known outage in advance: the host is
    // still answering, so it is degraded rather than down.
    const tlsDays =
      result.metrics && Number.isFinite(result.metrics.tlsDaysLeft) ? result.metrics.tlsDaysLeft : null;
    const tlsWarnDays = Number(runtime.check && runtime.check.tlsWarnDays) || TLS_WARN_DAYS;
    const tlsWarning = tlsDays != null && tlsDays <= tlsWarnDays;
    // A limit on an extra OID is amber the moment it is crossed, like a slow link.
    const over =
      result.metrics && Array.isArray(result.metrics.extra)
        ? result.metrics.extra.find((entry) => entry.over)
        : null;
    const status = !result.ok
      ? 'offline'
      : (result.latency != null && result.latency > runtime.slowMs) || tlsWarning || Boolean(over)
        ? 'degraded'
        : 'online';

    runtime.checks += 1;
    if (!result.ok) runtime.fails += 1;
    runtime.latency = result.latency;
    runtime.error = result.error || null;
    runtime.lastCheckAt = at;
    if (result.ok) runtime.lastOkAt = at;
    if (result.metrics) runtime.metrics = result.metrics;
    runtime.history.push({ t: at, ok: result.ok, ms: result.latency });
    if (runtime.history.length > MAX_HISTORY) runtime.history.shift();
    this.record(runtime, at, result);

    // A sustained slow or over-limit stretch is worth one alert. The clock runs on consecutive
    // samples only, so a trace bouncing across slowMs, or a value bouncing across its limit, never
    // accumulates its way into a page.
    const slow = result.ok && result.latency != null && result.latency > runtime.slowMs;
    const amber = slow || Boolean(over);
    if (!amber) runtime.degradedSince = null;
    else if (runtime.degradedSince == null) runtime.degradedSince = at;

    if (amber && !runtime.degradedAlerted && at - runtime.degradedSince >= this.degradedMs) {
      runtime.degradedAlerted = true;
      const minutes = Math.max(1, Math.round((at - runtime.degradedSince) / 60000));
      this.queueAlert({
        event: 'degraded',
        id: runtime.node.id,
        host: runtime.node.name,
        address: addressOf(runtime.node),
        status,
        message: over
          ? `${runtime.node.name} is over its limit: ${over.label} ${over.value} > ${over.above}`
          : `${runtime.node.name} has been slow for ${minutes} min (${fmtMs(result.latency)})`,
        error: null,
        latency: result.latency,
      });
    } else if (!amber && runtime.degradedAlerted) {
      runtime.degradedAlerted = false;
      // Falling offline clears the flag without a recovery message: the outage is the news.
      if (status !== 'offline') {
        this.queueAlert({
          event: 'recovered',
          id: runtime.node.id,
          host: runtime.node.name,
          address: addressOf(runtime.node),
          status,
          message: `${runtime.node.name} is responding normally again (${fmtMs(result.latency)})`,
          error: null,
          latency: result.latency,
        });
      }
    }

    // A certificate has a date rather than a stretch, so the first successful check inside the
    // warning window is worth a page and the first one after a renewal is worth an answer. A
    // failed check carries no certificate to judge and must not read as a renewal.
    if (result.ok && tlsDays != null) {
      if (tlsWarning && !runtime.certAlerted) {
        // Marked only when it enters the window: a muted host or one with no channel set tries
        // again on the next check instead of losing the warning for the life of the certificate.
        const queued = this.queueAlert({
          event: 'cert',
          id: runtime.node.id,
          host: runtime.node.name,
          address: addressOf(runtime.node),
          status,
          message: `${runtime.node.name} TLS certificate ${tlsExpiryText(tlsDays)}`,
          error: null,
          latency: result.latency,
        });
        if (queued) runtime.certAlerted = true;
      } else if (!tlsWarning && runtime.certAlerted) {
        runtime.certAlerted = false;
        this.queueAlert({
          event: 'renewed',
          id: runtime.node.id,
          host: runtime.node.name,
          address: addressOf(runtime.node),
          status,
          message: `${runtime.node.name} TLS certificate renewed — ${tlsExpiryText(tlsDays)}`,
          error: null,
          latency: result.latency,
        });
      }
    }

    // A failure streak is what a page waits for: one failed check is as often a dropped answer as
    // an outage, and the next check is what tells them apart.
    runtime.failStreak = result.ok ? 0 : runtime.failStreak + 1;

    const previous = runtime.status;
    runtime.status = status;
    const type =
      status === 'offline' ? 'down' : previous === 'offline' || previous === 'unknown' ? 'up' : 'warn';
    const message =
      status === 'offline'
        ? `${runtime.node.name} is not responding — ${result.error || 'no response'}`
        : `${runtime.node.name} is ${status} (${fmtMs(result.latency)})`;

    // Every transition is on record, including the first failed check of an outage that has not
    // been sent anywhere yet: the card already says offline, and the log says why.
    if (previous !== status) this.log(type, runtime, message);

    // The card says offline at the first failed check, because that is what the check saw; the page
    // waits until the host has failed `downAfter` checks in a row, then waits in the alert window.
    // A queued page is not reported yet: the window sets downAlerted only when a channel takes the
    // message, so a mute set while it waits leaves the outage unreported.
    if (status === 'offline') {
      if (runtime.downAlerted) {
        // A host that stays down gets one reminder per repeat period, counted from the page that
        // last left. The quiet window is part of the wait, so a reminder is never swallowed as a
        // duplicate of the page before it.
        if (!this.repeatMs) return;
        const wait = Math.max(this.repeatMs, this.alerts.quietMs + this.alertWindowMs);
        if (runtime.downAlertedAt == null || at - runtime.downAlertedAt < wait) return;
        if (this.hasQueuedDown(runtime.node.id)) return;
        this.queueAlert({
          event: 'down',
          repeat: true,
          id: runtime.node.id,
          host: runtime.node.name,
          address: addressOf(runtime.node),
          status,
          message,
          error: runtime.error,
          latency: runtime.latency,
        });
        return;
      }
      if (runtime.failStreak < this.downAfterFor(runtime)) return;
      if (this.hasQueuedDown(runtime.node.id)) return;
      this.queueAlert({
        event: 'down',
        id: runtime.node.id,
        host: runtime.node.name,
        address: addressOf(runtime.node),
        status,
        message,
        error: runtime.error,
        latency: runtime.latency,
      });
      return;
    }

    // Only a real outage and the recovery from one are worth a webhook; degraded stays quiet. A
    // recovery is only sent for an outage that was reported or is still queued in the window, so
    // a blip that paged nobody does not answer with a message about nothing.
    if (previous !== 'offline' || (!runtime.downAlerted && !this.hasQueuedDown(runtime.node.id))) {
      return;
    }
    runtime.downAlerted = false;
    runtime.downAlertedAt = null;
    this.queueAlert({
      event: 'up',
      id: runtime.node.id,
      host: runtime.node.name,
      address: addressOf(runtime.node),
      status,
      message,
      error: runtime.error,
      latency: runtime.latency,
    });
  }

  log(type, runtime, message) {
    this.events.unshift({
      id: this.eventSeq++,
      at: Date.now(),
      type,
      nodeId: runtime ? runtime.node.id : null,
      nodeName: runtime ? runtime.node.name : null,
      message,
    });
    if (this.events.length > MAX_EVENTS) this.events.length = MAX_EVENTS;
  }

  // A host can wait for its own count of failed checks; one that does not set one follows
  // `alerts.downAfter`.
  downAfterFor(runtime) {
    const own = runtime && runtime.node ? runtime.node.downAfter : null;
    return Number.isInteger(own) ? clamp(own, 1, MAX_DOWN_AFTER, this.downAfter) : this.downAfter;
  }

  // A down page still sitting in the alert window has not gone out; it is only owed to a channel.
  hasQueuedDown(id) {
    return this.pendingAlerts.some((alert) => alert.event === 'down' && alert.id === id);
  }

  // Transitions wait a short window so hosts failing together can be reported as one outage. An
  // alert with no channel, or for a muted host, does not enter the window; a mute set while it
  // waits still drops it when the window closes.
  queueAlert(alert) {
    if (!this.alerts.enabled || this.isMuted([alert.id])) return false;
    this.pendingAlerts.push(alert);
    if (!this.alertTimer) {
      this.alertTimer = setTimeout(() => {
        this.alertTimer = null;
        this.flushAlerts();
      }, this.alertWindowMs);
      this.alertTimer.unref();
    }
    return true;
  }

  flushAlerts() {
    const pending = this.pendingAlerts;
    this.pendingAlerts = [];
    if (!pending.length) return;

    const index = buildIndex(this.config.nodes || []);
    const allDowns = pending.filter((alert) => alert.event === 'down');
    const ups = pending.filter((alert) => alert.event === 'up');

    // A host behind a monitored ancestor that was reported down, or has not answered its own
    // check yet, is covered by that ancestor's outage: the ancestor is the news and the devices
    // behind it would only page twice. The ancestor has to be outside this window's down alerts,
    // because hosts that failed together are grouped below instead. A page held here is not
    // marked as reported, so the host sends its own once the ancestor is back and it is still down.
    const downIds = new Set(allDowns.map((alert) => alert.id));
    const held = new Set();
    for (const alert of allDowns) {
      if (this.heldByAncestor(index, alert.id, downIds)) held.add(alert.id);
    }
    const downs = allDowns.filter((alert) => !held.has(alert.id));
    // An outage page held in this window leaves no recovery to send if the host answers before
    // the next check, because nobody was told it went down.
    const sendableUps = ups.filter((alert) => !held.has(alert.id));

    if (downs.length) this.sendDowns(index, downs);
    if (sendableUps.length) this.sendUps(index, sendableUps);
    // A slow stretch, an expiring certificate and their recoveries are one host's story, not a
    // group's, so these are never merged.
    for (const alert of pending) {
      if (alert.event !== 'down' && alert.event !== 'up') this.deliver(alert, [alert.id]);
    }
  }

  // True when a monitored ancestor is down and was reported, or has not answered its own check
  // yet. An ancestor whose page was never sent (muted or dropped), or whose own down page is in
  // this same window (grouped with this host instead), does not hold this page.
  heldByAncestor(index, id, downIds) {
    let cursor = index.byId.get(id);
    while (cursor && cursor.parent && index.byId.has(cursor.parent)) {
      cursor = index.byId.get(cursor.parent);
      if (!cursor.check || downIds.has(cursor.id)) continue;
      const runtime = this.runtimes.get(cursor.id);
      if (!runtime || this.isMuted([cursor.id])) continue;
      if (runtime.status === 'unknown') return true;
      if (runtime.status === 'offline' && runtime.downAlerted) return true;
    }
    return false;
  }

  // Alerts are dropped while a mute covers every host involved, and notify() refuses one the quiet
  // window covers or the channels cannot take. The answer says whether the alert left the window.
  deliver(alert, ids) {
    if (this.isMuted(ids)) return false;
    return this.alerts.notify(alert);
  }

  isMuted(ids) {
    const now = Date.now();
    if (this.mutedUntil > now) return true;
    // A working window silences a page only when it covers every host the page is about, the
    // same rule the per-host mutes follow: a partial window never hides a wider outage. A
    // repeating window counts only while one of its occurrences is running.
    const active = this.maintenance.filter((window) => maintenanceActive(window, now));
    if (
      active.some(
        (window) => window.nodes === null || ids.every((id) => window.nodes.includes(id)),
      )
    ) {
      return true;
    }
    return ids.every((id) => {
      const runtime = this.runtimes.get(id);
      return runtime && runtime.mutedUntil > now;
    });
  }

  muteAll(minutes) {
    this.mutedUntil = minutes ? Date.now() + minutes * 60000 : null;
    this.log('system', null, minutes ? `All alerts muted for ${minutes} min` : 'All alerts unmuted');
    this.persist();
  }

  muteNode(id, minutes) {
    const runtime = this.runtimes.get(id);
    if (!runtime || !runtime.check) return false;
    runtime.mutedUntil = minutes ? Date.now() + minutes * 60000 : null;
    this.log(
      'system',
      runtime,
      minutes ? `Alerts muted for ${runtime.node.name} (${minutes} min)` : `Alerts unmuted for ${runtime.node.name}`,
    );
    this.persist();
    return true;
  }

  activeMute(until) {
    return until && until > Date.now() ? until : null;
  }

  sendDowns(index, downs) {
    const statusOf = (id) => {
      const runtime = this.runtimes.get(id);
      return runtime ? runtime.status : undefined;
    };
    const plan = planGroups(
      index,
      downs.map((alert) => alert.id),
      statusOf,
    );
    const byId = new Map(downs.map((alert) => [alert.id, alert]));

    // An outage is reported only when this window hands its page to a channel. A dropped page does
    // not mark the outage, so the next failed check tries again and a later recovery has nothing
    // to answer. A host that answered while the page waited is online again, so it is not marked
    // even if the page goes out.
    let changed = false;
    const markReported = (ids, delivered) => {
      if (!delivered) return;
      const now = Date.now();
      for (const id of ids) {
        const runtime = this.runtimes.get(id);
        if (!runtime || runtime.status !== 'offline') continue;
        // Already-reported hosts are marked again on a reminder: the clock for the next one
        // counts from the page that just left.
        runtime.downAlerted = true;
        runtime.downAlertedAt = now;
        changed = true;
      }
    };

    for (const id of plan.singles) markReported([id], this.deliver(byId.get(id), [id]));

    for (const { root, members } of plan.groups) {
      const runtime = root.check ? this.runtimes.get(root.id) : null;
      const reason = runtime && runtime.error ? ` — ${runtime.error}` : '';
      const behind =
        members.length === 1
          ? '1 host behind it is down'
          : `${members.length} hosts behind it are down`;
      const alert = {
        event: 'down',
        id: root.id,
        host: root.name,
        address: root.check ? addressOf(root) : '',
        status: 'offline',
        message: root.check
          ? `${root.name} is not responding${reason} · ${behind}`
          : `${root.name} looks down — ${members.length} hosts behind it stopped responding`,
        error: runtime ? runtime.error : null,
        latency: null,
        affects: members.map((id) => byId.get(id).host),
      };
      if (!root.check) alert.inferred = true;
      const ids = root.check ? [root.id, ...members] : members;
      const delivered = this.deliver(alert, ids);
      markReported(ids, delivered);
      if (!delivered) continue;

      for (const id of members) this.alertGroups.set(id, root.id);
      if (byId.has(root.id)) this.alertGroups.set(root.id, root.id);
    }

    if (changed) this.persist(true);
  }

  sendUps(index, ups) {
    const grouped = new Map();
    const upIds = new Set(ups.map((alert) => alert.id));

    for (const alert of ups) {
      const rootId = this.alertGroups.get(alert.id);
      this.alertGroups.delete(alert.id);
      const root = rootId ? index.byId.get(rootId) : null;
      if (!root) {
        this.deliver(alert, [alert.id]);
        continue;
      }
      // A grouped recovery names the root only when the root itself is back, or — for an inferred
      // parent with no check — when every host it covered is back. A member that recovers first
      // sends its own message, so "is back" never goes out while the parent is still offline.
      if (root.check && !upIds.has(root.id)) {
        this.deliver(alert, [alert.id]);
        continue;
      }
      if (!root.check) {
        const stillDown = [...this.alertGroups].some(([id, rid]) => rid === rootId && !upIds.has(id));
        if (stillDown) {
          this.deliver(alert, [alert.id]);
          continue;
        }
      }
      if (!grouped.has(rootId)) grouped.set(rootId, []);
      grouped.get(rootId).push(alert);
    }

    for (const [rootId, recovered] of grouped) {
      const root = index.byId.get(rootId);
      const hosts = recovered.filter((alert) => alert.id !== rootId);
      const alert = {
        event: 'up',
        id: root.id,
        host: root.name,
        address: root.check ? addressOf(root) : '',
        status: 'online',
        message: hosts.length
          ? `${root.name} is back — ${hosts.length} ${hosts.length === 1 ? 'host' : 'hosts'} recovered`
          : `${root.name} is back`,
        error: null,
        latency: null,
      };
      if (hosts.length) alert.affects = hosts.map((item) => item.host);
      if (!root.check) alert.inferred = true;
      this.deliver(alert, recovered.map((item) => item.id));
      // Members still down when a monitored root comes back get their own recovery later instead
      // of answering with the parent's page a second time.
      if (root.check) {
        for (const [id, rid] of this.alertGroups) {
          if (rid === rootId) this.alertGroups.delete(id);
        }
      }
    }
  }

  addNode(node) {
    const runtime = this.register(node);
    if (runtime && runtime.check) this.schedule(runtime, 60);
    this.log('system', null, `Added ${node.check ? 'host' : node.kind || 'node'} ${node.name}`);
    this.persist();
    return runtime;
  }

  // Journal a change to the shape of the network so the event log shows who moved.
  describeChange(message, id) {
    this.log('system', id ? this.runtimes.get(id) || null : null, message);
    this.persist();
  }

  // A check that gained an OID still watches the same host, so the next GET reads one more object
  // and the counters, history and stretch clocks stay as they are.
  setCheck(id, check) {
    const runtime = this.runtimes.get(id);
    if (!runtime) return false;
    runtime.check = check;
    return true;
  }

  // Re-pointing a host starts it over: old history belongs to the old target.
  updateNode(id, check) {
    const runtime = this.runtimes.get(id);
    if (!runtime) return false;
    if (runtime.timer) {
      clearTimeout(runtime.timer);
      runtime.timer = null;
    }
    runtime.check = check;
    runtime.status = 'unknown';
    runtime.latency = null;
    runtime.error = null;
    runtime.lastCheckAt = null;
    runtime.lastOkAt = null;
    runtime.metrics = null;
    runtime.history = [];
    runtime.buckets = new Map();
    runtime.hours = new Map();
    runtime.checks = 0;
    runtime.fails = 0;
    runtime.failStreak = 0;
    runtime.downAlerted = false;
    runtime.downAlertedAt = null;
    runtime.certAlerted = false;
    runtime.slowMs = Number(check.slowMs) || SLOW_DEFAULT;
    this.log('system', runtime, `Now checking ${runtime.node.name} at ${addressOf(runtime.node)}`);
    this.schedule(runtime, 50);
    this.persist();
    return true;
  }

  removeNode(id) {
    const runtime = this.runtimes.get(id);
    this.runtimes.delete(id);
    this.alertGroups.delete(id);
    if (runtime && runtime.timer) clearTimeout(runtime.timer);
    if (runtime) {
      this.log(
        'system',
        null,
        runtime.check
          ? `Stopped monitoring ${runtime.node.name}`
          : `Removed ${runtime.node.name} from the diagram`,
      );
    }
    this.persist();
  }

  snapshot() {
    const nodes = [];
    for (const runtime of this.runtimes.values()) {
      const node = runtime.node;
      nodes.push({
        id: node.id,
        name: node.name,
        kind: node.kind || 'server',
        tier: Number.isFinite(node.tier) ? node.tier : 3,
        parent: node.parent || null,
        detail: node.detail || '',
        address: addressOf(node),
        check: runtime.check
          ? {
              type: checkKind(runtime.check),
              address: runtime.check.host || runtime.check.url || '',
              port: runtime.check.port || null,
              ...(runtime.check.expect ? { expect: runtime.check.expect } : {}),
              ...(runtime.check.server ? { server: runtime.check.server } : {}),
              // The extra OIDs as saved, so a reading can be listed and fixed in the editor while
              // the host is unreachable and no walk can answer.
              ...(runtime.check.oids ? { oids: runtime.check.oids } : {}),
            }
          : null,
        monitored: Boolean(runtime.check),
        // A host's own count of failed checks before a down page, or null to follow alerts.downAfter.
        downAfter: Number.isInteger(node.downAfter) ? node.downAfter : null,
        status: runtime.status,
        latency: runtime.latency,
        error: runtime.error,
        lastCheckAt: runtime.lastCheckAt,
        // When the readings were last read: a failed check keeps the old values, so this is the
        // time the editor dates them by.
        lastOkAt: runtime.lastOkAt,
        // When the current slow stretch began, so the card can say how long it has been amber.
        degradedSince: runtime.degradedSince,
        metrics: runtime.metrics,
        uptime: percentage(runtime.checks, runtime.fails),
        uptime24: this.dailyUptime(runtime),
        uptime7: this.hourlyUptime(runtime, WEEK_HOURS),
        uptime30: this.hourlyUptime(runtime, HOUR_COUNT),
        buckets: this.recentLatency(runtime),
        mutedUntil: this.activeMute(runtime.mutedUntil),
        history: runtime.history.slice(-40),
      });
    }

    const monitored = nodes.filter((node) => node.monitored);
    const count = (status) => monitored.filter((node) => node.status === status).length;
    const latencies = monitored.map((node) => node.latency).filter((value) => value != null);
    const avgLatency = latencies.length
      ? round1(latencies.reduce((sum, value) => sum + value, 0) / latencies.length)
      : null;

    const now = Date.now();
    return {
      title: this.config.title || 'Network',
      mode: this.mode,
      pollMs: this.interval,
      startedAt: this.startedAt,
      now,
      lastCheckAt: this.lastCheckAt,
      // The global default the host dialog shows for a host without a count of its own, and how
      // long a host that stays down waits for a reminder.
      alerts: { ...this.alerts.status, downAfter: this.downAfter, repeatMs: this.repeatMs },
      // Whether the outside world last heard from this process. The URL itself stays private.
      heartbeat: this.heartbeat.status,
      // Active and upcoming planned windows; an ended one is not shown or kept. A repeating
      // window shows the occurrence that is running or next, which is what the header chip counts
      // down to.
      maintenance: this.maintenance
        .map((window) => {
          const slot = maintenanceAt(window, now);
          if (!slot) return null;
          return {
            ...window,
            start: slot.start,
            end: slot.end,
            active: maintenanceActive(window, now),
            nodes: window.nodes ? window.nodes.slice() : null,
          };
        })
        .filter(Boolean)
        .sort((a, b) => a.start - b.start),
      // A journal that cannot be written is the same kind of invisible failure as a loop that
      // stopped checking, so it travels with the state the dashboard already renders.
      journal: this.journal ? this.journal.status : null,
      mutedUntil: this.activeMute(this.mutedUntil),
      summary: {
        total: monitored.length,
        online: count('online'),
        degraded: count('degraded'),
        offline: count('offline'),
        unknown: count('unknown'),
        avgLatency,
      },
      nodes,
      events: this.events.slice(0, 60),
    };
  }
}

module.exports = {
  Monitor,
  parsePingOutput,
  tlsDaysLeft,
  maintenanceOf,
  maintenanceAt,
  maintenanceActive,
  maintenancePeriod,
};
