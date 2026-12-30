'use strict';

const crypto = require('node:crypto');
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

// The dashboard never sees the URLs, so a second way out needs a name to tell one from another.
// The legacy single field is one target called Webhook, under the id `default`.
const LEGACY_ID = 'default';
const LEGACY_NAME = 'Webhook';

// What a webhook receives. json is the alert object the API has always posted; the others are
// the small bodies chat and push services accept without a relay in front of them. The format
// belongs to the target, so one alert can still reach a script and a phone.
const DEFAULT_WEBHOOK_FORMAT = 'json';
const WEBHOOK_FORMATS = ['json', 'slack', 'discord', 'ntfy', 'gotify'];
// Discord refuses content over 2000 characters, Slack stops at 40000 and ntfy's default message
// limit is 4096 bytes. A grouped outage that names many hosts is the one alert that can reach
// those caps; it is cut with an ellipsis rather than rejected by the service.
const SLACK_LIMIT = 39000;
const DISCORD_LIMIT = 2000;
const NTFY_LIMIT_BYTES = 4000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());
const queueId = () => `q-${crypto.randomBytes(4).toString('hex')}`;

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

// The format a target asks for, or null when it names one this build does not send. An absent or
// empty value is the original JSON body, so a file written before formats existed needs no edit.
function webhookFormat(value) {
  if (value == null || value === '') return DEFAULT_WEBHOOK_FORMAT;
  return typeof value === 'string' && WEBHOOK_FORMATS.includes(value) ? value : null;
}

function clip(text, limit) {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1)}…`;
}

// ntfy's cap is in bytes, and a message may hold characters wider than one byte. Cutting the
// UTF-8 buffer at the limit can split a character, which toString turns into U+FFFD at the end;
// dropping that replacement keeps the text clean and inside the cap with the ellipsis added.
function clipBytes(text, limit) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= limit) return text;
  let cut = bytes.subarray(0, limit - 3).toString('utf8');
  if (cut.endsWith('\uFFFD')) cut = cut.slice(0, -1);
  return `${cut}…`;
}

// A header value cannot hold control characters, and Node refuses anything outside Latin-1.
// Keeping the ntfy Title to printable ASCII leaves a non-ASCII host name intact in the body.
function headerText(text) {
  const ascii = String(text).replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim();
  return ascii || 'Netwatch';
}

// The webhook targets the config describes: the legacy single `webhook` string (kept so an old
// file needs no edit) followed by the `webhooks` list. An env NETWATCH_WEBHOOK outranks the file
// and is the only target it leaves, because a write the dashboard made while that is set would
// otherwise be delivered behind its back.
function parseTargets(settings, envWebhook, envFormat) {
  const sources = [];
  if (envWebhook) {
    sources.push({ id: 'env', name: 'NETWATCH_WEBHOOK', url: envWebhook, format: envFormat });
  } else {
    const legacy = typeof settings.webhook === 'string' ? settings.webhook.trim() : '';
    if (legacy) sources.push({ id: LEGACY_ID, name: LEGACY_NAME, url: legacy });
    for (const entry of Array.isArray(settings.webhooks) ? settings.webhooks : []) {
      if (!entry || typeof entry !== 'object') continue;
      const url = typeof entry.url === 'string' ? entry.url.trim() : '';
      if (!url) continue;
      sources.push({
        id: typeof entry.id === 'string' && entry.id ? entry.id : `webhook-${sources.length + 1}`,
        name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : LEGACY_NAME,
        url,
        format: entry.format,
      });
    }
  }

  const targets = [];
  for (const source of sources) {
    const format = webhookFormat(source.format);
    if (!format) throw new Error(`Webhook format must be one of ${WEBHOOK_FORMATS.join(', ')}`);
    let parsed = null;
    try {
      parsed = new URL(source.url);
    } catch {
      // Reported below, the same way as a URL with the wrong protocol.
    }
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      throw new Error('Only http and https webhooks are supported');
    }
    targets.push({ id: source.id, name: source.name, url: parsed, format, health: health() });
  }
  return targets;
}

// Posts each webhook the body its format names and sends the same alert by email, keeping each
// kind of alert per host to one per quiet period. Delivery retries briefly, but checks never wait.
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
    // Demo mode keeps the targets and only refuses to deliver: switching to live from the
    // dashboard has to start sending without a restart, and no secret leaves this object.
    this.live = Boolean(live);
    this.emailHealth = health();
    this.smtpPassword = typeof env.smtpPassword === 'string' ? env.smtpPassword : '';
    this.mail = null;

    const override = typeof env.webhook === 'string' ? env.webhook.trim() : '';
    const overrideFormat = typeof env.webhookFormat === 'string' ? env.webhookFormat.trim() : '';
    try {
      this.targets = parseTargets(settings, override, overrideFormat);
    } catch (err) {
      // A config with a broken URL is caught by --check and reload; a hand-started process keeps
      // running with no webhook rather than believing it will deliver.
      console.error(`netwatch: alerts disabled — ${err.message}`);
      this.targets = [];
    }
    this.webhooksLocked = Boolean(override);

    // Email settings are validated by --check too; this is what keeps a monitor that was started
    // by hand from believing it will deliver when it will not.
    const { settings: mail, problems } = readEmailSettings(settings.email, this.smtpPassword);
    if (problems.length) console.error(`netwatch: email alerts disabled — ${problems[0]}`);
    else this.mail = mail;

    if ((this.targets.length || this.mail) && !this.live) {
      console.error('netwatch: alerts configured but ignored in demo mode');
    }
  }

  get enabled() {
    return this.live && (this.targets.length > 0 || this.mail !== null);
  }

  // The dashboard edits the webhook targets without ever reading their URLs back, so this is the
  // one way in. Nothing changes unless every new value is usable, so a rejected save leaves the
  // working targets in place rather than switching alerting off as a side effect.
  configure(settings) {
    const quietMs = quietOf(settings.quietMs);
    if (this.webhooksLocked) {
      this.quietMs = quietMs;
      return null;
    }
    let targets;
    try {
      targets = parseTargets(settings, '');
    } catch (err) {
      return err.message;
    }
    // Health follows a target that kept both its id and its URL; a new address starts clean.
    for (const target of targets) {
      const old = this.targets.find((entry) => entry.id === target.id && entry.url.href === target.url.href);
      if (old) target.health = old.health;
    }
    this.quietMs = quietMs;
    this.targets = targets;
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
      outbox: this.outbox.map((entry) => ({
        ...entry,
        channels: { webhooks: [...entry.channels.webhooks], email: entry.channels.email },
      })),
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
      // A journal written before there could be more than one webhook says `webhook: true`: the
      // alert is owed to the target that exists now. A target that was removed later is dropped
      // when the entry is next tried, because nobody can receive through it.
      let webhooks = [];
      if (Array.isArray(channels.webhooks)) {
        webhooks = channels.webhooks.filter((id) => typeof id === 'string');
      } else if (channels.webhook === true) {
        webhooks = this.targets.map((target) => target.id);
      }
      const email = channels.email === true;
      if (!webhooks.length && !email) continue;
      queued.push({
        id: typeof entry.id === 'string' && entry.id ? entry.id : queueId(),
        payload: entry.payload,
        channels: { webhooks, email },
        attempts: Number.isFinite(entry.attempts) ? Math.max(0, Math.floor(entry.attempts)) : 0,
        firstAt: Number.isFinite(entry.firstAt) ? entry.firstAt : at,
        nextAt: Number.isFinite(entry.nextAt) ? entry.nextAt : at,
      });
    }
    this.outbox = queued.slice(-OUTBOX_MAX);
    this.schedule();
  }

  get status() {
    const targets = this.targets;
    const delivered = targets.map((target) => target.health.lastDeliveredAt).filter((value) => value != null);
    const failing = targets.filter((target) => target.health.lastError);
    // One target keeps the plain error a single channel always had; several say which one failed,
    // so a notice about two destinations does not leave the operator guessing.
    let lastError = null;
    if (failing.length) {
      lastError =
        targets.length === 1
          ? failing[0].health.lastError
          : failing.map((target) => `${target.name}: ${target.health.lastError}`).join('; ');
    }
    const errorAt = failing.map((target) => target.health.lastErrorAt || 0).filter((value) => value > 0);
    return {
      enabled: this.enabled,
      // Whether any URL is stored, which is not the same as delivering: demo mode has one and
      // still sends nothing. The URLs themselves are deliberately absent — reads are open unless
      // a token is set, and the page should never hold a webhook token.
      configured: targets.length > 0,
      quietMs: this.quietMs,
      webhooksLocked: this.webhooksLocked,
      // Alerts the monitor still owes someone: a number that is only honest if it survives the
      // process that went down mid-outage.
      queued: this.outbox.length,
      oldestQueuedAt: this.outbox.length ? this.outbox[0].firstAt : null,
      dropped: this.dropped,
      // What the Alerts dialog lists, one row per alert still owed, so an operator can see which
      // host and event are stuck and send a retry or a drop for one of them.
      queue: this.outbox.map((entry) => ({
        id: entry.id,
        host: entry.payload.host || entry.payload.id || 'netwatch',
        event: entry.payload.event || '',
        firstAt: entry.firstAt,
        nextAt: entry.nextAt,
        channels: { webhooks: [...entry.channels.webhooks], email: entry.channels.email },
      })),
      lastDeliveredAt: delivered.length ? Math.max(...delivered) : null,
      lastError,
      lastErrorAt: errorAt.length ? Math.max(...errorAt) : null,
      failures: targets.reduce((sum, target) => sum + target.health.failures, 0),
      // Each target on its own, so the dialog can name it, say which one is failing and show the
      // body it asks for.
      webhooks: targets.map((target) => ({
        id: target.id,
        name: target.name,
        format: target.format,
        ...target.health,
      })),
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

  // Only called once the caller has checked that a channel is configured. Every channel is tried,
  // so a test button cannot say "sent" while one of the ways out is broken.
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
    const webhooks = [];
    for (const target of this.targets) {
      const result = await this.sendToWebhook(payload, target);
      webhooks.push({ id: target.id, name: target.name, ...result });
    }
    const email = this.mail ? await this.sendToEmail(payload) : null;
    let webhook = null;
    if (webhooks.length === 1) webhook = webhooks[0];
    else if (webhooks.length > 1) webhook = { ok: webhooks.every((result) => result.ok), results: webhooks };
    const ran = [...webhooks, email].filter(Boolean);
    return { ok: ran.length > 0 && ran.every((result) => result.ok), webhook, webhooks, email };
  }

  // Checks never wait on delivery, but an alert is not dropped either: it goes into a short
  // outbox that is written to the journal, and is tried again until an hour has passed. Every
  // channel is independent, so one target or the mailbox failing does not silence the rest.
  deliver(payload) {
    const channels = { webhooks: this.targets.map((target) => target.id), email: this.mail !== null };
    if (!channels.webhooks.length && !channels.email) return;

    const at = Date.now();
    this.outbox.push({ id: queueId(), payload, channels, attempts: 0, firstAt: at, nextAt: at });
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

    const webhookErrors = [];
    let emailError = null;

    // A target removed since the alert was queued is no longer a place to send it; the others
    // still get the page.
    if (entry.channels.webhooks.length) {
      for (const id of [...entry.channels.webhooks]) {
        const target = this.targets.find((item) => item.id === id);
        if (!target) {
          entry.channels.webhooks = entry.channels.webhooks.filter((item) => item !== id);
          continue;
        }
        const result = await this.sendToWebhook(entry.payload, target);
        if (result.ok) entry.channels.webhooks = entry.channels.webhooks.filter((item) => item !== id);
        else webhookErrors.push(this.targets.length > 1 ? `${target.name}: ${result.error}` : result.error);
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

    if (!entry.channels.webhooks.length && !entry.channels.email) {
      this.remove(entry);
      this.onChange(true);
      return;
    }

    if (entry.attempts === 0) {
      const webhookError = webhookErrors.length ? webhookErrors.join('; ') : null;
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

  clearTimer() {
    if (!this.pumpTimer) return;
    clearTimeout(this.pumpTimer);
    this.pumpTimer = null;
  }

  // The dashboard's two controls on the queue. Retry makes one entry due now instead of after
  // its backoff; drop forgets it. Both answer whether the id was still in the queue.
  retry(id) {
    const entry = this.outbox.find((item) => item.id === id);
    if (!entry) return false;
    entry.nextAt = Date.now();
    this.clearTimer();
    this.onChange(true);
    this.pump();
    return true;
  }

  drop(id) {
    const entry = this.outbox.find((item) => item.id === id);
    if (!entry) return false;
    this.remove(entry);
    // Not counted in `dropped`: that counter is for alerts the hour ran out on, and this one was
    // let go on purpose.
    this.onChange(true);
    this.clearTimer();
    this.schedule();
    return true;
  }

  remove(entry) {
    const index = this.outbox.indexOf(entry);
    if (index >= 0) this.outbox.splice(index, 1);
  }

  // One target, the first unless one is named. Every target keeps its own health so the dialog
  // can say which one is failing.
  async sendToWebhook(payload, target = this.targets[0]) {
    if (!target) return { ok: false, error: 'no webhook is set' };
    let reason = '';
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      if (attempt) await sleep(RETRY_DELAYS[attempt - 1]);
      const result = await this.post(payload, target);
      if (result.ok) {
        target.health = { lastDeliveredAt: Date.now(), lastError: null, lastErrorAt: null, failures: 0 };
        return result;
      }
      reason = result.error;
    }
    // A delivery that got this far was tried three times; anything that failed stays on record
    // until one succeeds, so "alerts are failing" survives a quiet period with no alerts.
    target.health.failures += 1;
    target.health.lastError = reason;
    target.health.lastErrorAt = Date.now();
    return { ok: false, error: reason, failures: target.health.failures };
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
      down: alert.repeat ? 'is still down' : 'is down',
      up: 'is back',
      degraded: 'has been slow',
      cert: 'TLS certificate expires soon',
      recovered: 'is responding normally again',
      renewed: 'TLS certificate renewed',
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

  // The body one target reads, and the headers it needs. JSON is the alert object exactly as it
  // always was; the chat and push formats carry the human text the email uses, because a phone
  // alert is read, not parsed.
  requestFor(payload, format) {
    const kind = webhookFormat(format) || DEFAULT_WEBHOOK_FORMAT;
    if (kind === 'json') {
      return { body: JSON.stringify(payload), contentType: 'application/json' };
    }
    const { subject, text } = this.messageFor(payload);
    const line = `${subject}\n${text}`;
    if (kind === 'slack') {
      return {
        body: JSON.stringify({ text: clip(line, SLACK_LIMIT) }),
        contentType: 'application/json',
      };
    }
    if (kind === 'discord') {
      return {
        body: JSON.stringify({ content: clip(line, DISCORD_LIMIT) }),
        contentType: 'application/json',
      };
    }
    if (kind === 'gotify') {
      // The push URL already carries its application token; the body is Gotify's message form.
      // Priority 5 is a normal notification rather than a silent one.
      return {
        body: JSON.stringify({ title: subject, message: text, priority: 5 }),
        contentType: 'application/json',
      };
    }
    // ntfy publishes the plain body as the message and reads its title from the request header.
    return {
      body: clipBytes(text, NTFY_LIMIT_BYTES),
      contentType: 'text/plain; charset=utf-8',
      headers: { title: clip(headerText(subject), 250) },
    };
  }

  post(payload, target) {
    const request = this.requestFor(payload, target.format);
    const body = request.body;
    return new Promise((resolve) => {
      const transport = target.url.protocol === 'https:' ? https : http;
      const req = transport.request(
        target.url,
        {
          method: 'POST',
          timeout: POST_TIMEOUT_MS,
          headers: {
            'content-type': request.contentType,
            'content-length': Buffer.byteLength(body),
            'user-agent': 'netwatch/1.0',
            ...request.headers,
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

module.exports = { Alerts, WEBHOOK_FORMATS, DEFAULT_WEBHOOK_FORMAT, webhookFormat };
