'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Monitor, maintenanceOf, maintenanceAt, maintenancePeriod } = require('./lib/monitor');
const { Journal } = require('./lib/journal');
const { SseHub } = require('./lib/sse');
const { readEmailSettings } = require('./lib/smtp');
const {
  DEFAULT_EVERY_MS,
  MIN_EVERY_MS,
  MAX_EVERY_MS,
  validEveryMs,
  parseHeartbeatUrl,
  heartbeatProblem,
} = require('./lib/heartbeat');
const { WEBHOOK_FORMATS, DEFAULT_WEBHOOK_FORMAT, webhookFormat } = require('./lib/alerts');
const { snmpWalk, WALK_ROOT, MAX_EXTRA_OIDS, valueText } = require('./lib/snmp');
const { version: VERSION } = require('./package.json');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const CONFIG_PATH = path.resolve(process.env.CONFIG || path.join(ROOT, 'network.json'));
const JOURNAL_PATH = path.resolve(
  process.env.JOURNAL || path.join(path.dirname(CONFIG_PATH), 'netwatch.journal.json'),
);
// Every save from the dashboard keeps the file it replaced. Ten of them is enough to undo a
// session, and the directory sits beside the config so one backup covers both. A copy that
// cannot be written never fails the save it was protecting.
const HISTORY_DIR = path.join(path.dirname(CONFIG_PATH), 'netwatch-history');
const HISTORY_KEEP = 10;
const HISTORY_NAME = /^\d{4}-\d{2}-\d{2}T[\d-]+Z-\d{3}\.json$/;
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
// Optional: the token that unlocks the host. When set, every change needs it in the Authorization
// header, and every read needs it or NETWATCH_READ_TOKEN. The dashboard asks for a token once,
// keeps it for the tab, and receives an HttpOnly cookie with the same proof so the event stream
// (which cannot send a header) and page reloads work. The cookie holds a value derived from the
// token, not the token.
const TOKEN = (process.env.NETWATCH_TOKEN || '').trim();
// Optional: a token that only reads. Prometheus, a wall display or a script gets this one so it
// can see the data without the right to change anything. A change still needs NETWATCH_TOKEN;
// when only this token is set, every change is refused rather than left open.
const READ_TOKEN = (process.env.NETWATCH_READ_TOKEN || '').trim();
// Reads need a token when either one is set; changes need TOKEN.
const AUTH_REQUIRED = Boolean(TOKEN || READ_TOKEN);
const READ_COOKIE = 'netwatch_auth';
const AUTH_VALUE = TOKEN ? crypto.createHmac('sha256', TOKEN).update('netwatch-dashboard').digest('hex') : '';
const READ_AUTH_VALUE = READ_TOKEN
  ? crypto.createHmac('sha256', READ_TOKEN).update('netwatch-dashboard').digest('hex')
  : '';
const TOKEN_MESSAGE = 'This host needs a token: send Authorization: Bearer <NETWATCH_TOKEN>';
// Name only the tokens that are set: telling a reader to send an unset variable helps no one.
const READ_MESSAGE = READ_TOKEN
  ? `This host needs a token: send Authorization: Bearer ${
      TOKEN ? '<NETWATCH_TOKEN> or <NETWATCH_READ_TOKEN>' : '<NETWATCH_READ_TOKEN>'
    }`
  : TOKEN_MESSAGE;
const READ_ONLY_MESSAGE = 'This host is read-only: set NETWATCH_TOKEN to allow changes';
// A handful of destinations is plenty, and each one costs a retry chain in the outbox.
const MAX_WEBHOOKS = 5;
// An exported config is small, but a topology with many nodes and OIDs can pass the 16 KB body
// limit that every other route keeps to.
const MAX_IMPORT_BODY = 262144;
// An env webhook outranks the file, so the dashboard cannot set one while this is in play: it
// would report success and deliver to the other URL.
const ENV_WEBHOOK = (process.env.NETWATCH_WEBHOOK || '').trim();
// The env webhook's body format. The URL can stay out of the file, so its format can too; json is
// what every target received before formats existed.
const ENV_WEBHOOK_FORMAT = (process.env.NETWATCH_WEBHOOK_FORMAT || '').trim();
// An external heartbeat URL is usually a bearer token, so an env override keeps it out of the
// file while still outranking anything a dashboard save or a reload would put there.
const ENV_HEARTBEAT = (process.env.NETWATCH_HEARTBEAT || '').trim();
// The one secret email alerting needs, and the only place it is read from: a password in
// network.json would be rewritten into every dashboard save and every backup of the file.
const ENV_SMTP_PASSWORD = process.env.NETWATCH_SMTP_PASSWORD || '';
const ENV_MODE = (process.env.MODE || '').trim();
// Loopback is the only bind address the rest of the network cannot reach. Anything else serves
// host names, addresses and statuses to whoever can route to the port.
const LOOPBACK_HOST = /^(?:127(?:\.\d+){1,3}|::1|localhost|\[::1\])$/i;
const OPEN_TO_LAN = !AUTH_REQUIRED && !LOOPBACK_HOST.test(HOST);
// install.sh sets this for the `--check` it runs against the checkout: that file is the template
// it copies 0640 and checks again once installed, so it is not a config in use. A path that looks
// like a checkout says nothing about whether the file is serving anything, so the caller says it.
const CONFIG_IS_TEMPLATE = process.env.NETWATCH_CONFIG_TEMPLATE === '1';
const MAX_BODY = 16384;
const HOST_PATTERN = /^[A-Za-z0-9._:%-]{1,253}$/;
// An extra OID is a dotted number and nothing else: a walk prints one, and a typo here is read by
// every poll, so it is refused once rather than reported forever.
const OID_PATTERN = /^\d+(\.\d+)+$/;
const INFRA_KINDS = ['cloud', 'firewall', 'switch'];
const KINDS = new Set([...INFRA_KINDS, 'server', 'storage', 'client']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Packaging asks for the version without a config file, so this answers before anything is read.
if (process.argv.includes('--version')) {
  console.log(VERSION);
  return;
}

let config;
try {
  config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
} catch (err) {
  console.error(`Could not read config at ${CONFIG_PATH}: ${err.message}`);
  process.exit(1);
}
// JSON.parse returns whatever the file held; everything below assumes an object.
if (!config || typeof config !== 'object' || Array.isArray(config)) {
  console.error(`Could not read config at ${CONFIG_PATH}: expected a JSON object`);
  process.exit(1);
}
// Validation and a reload both read the file as written, before the env override and the array
// fix-up below.
const configWarnings = configProblems(config);

// The mode a dashboard edit writes back: the one in the file, never the env override.
let fileMode = config.mode;
if (ENV_MODE) config.mode = ENV_MODE;
// The monitor only ever gets an array.
if (!Array.isArray(config.nodes)) config.nodes = [];
// Not a problem with the file, and not a reason to fail a start: the config works, it is just
// readable by people who have no business seeing the webhook token in it.
const secretWarnings = exposedSecrets();
if (process.argv.includes('--check')) {
  for (const problem of configWarnings) console.error(`${CONFIG_PATH}: ${problem}`);
  for (const problem of secretWarnings) console.error(`${CONFIG_PATH}: ${problem}`);
  if (configWarnings.length) process.exitCode = 1;
  else console.log(`${CONFIG_PATH}: ok, ${config.nodes.length} node${config.nodes.length === 1 ? '' : 's'}`);
  return;
}
for (const problem of configWarnings) console.error(`netwatch: config: ${problem}`);
for (const problem of secretWarnings) console.error(`netwatch: config: ${problem}`);

if (process.argv.includes('--probe')) {
  probeConfig().then((failed) => {
    process.exitCode = failed ? 1 : 0;
  });
  return;
}

// The node id follows the flag, and the root OID is optional after it.
const walkIndex = process.argv.indexOf('--snmp-walk');
if (walkIndex !== -1) {
  walkConfig(process.argv[walkIndex + 1], process.argv[walkIndex + 2]).then((code) => {
    process.exitCode = code;
  });
  return;
}

const journal = new Journal(JOURNAL_PATH);
const monitor = new Monitor(config, journal, {
  webhook: ENV_WEBHOOK || null,
  webhookFormat: ENV_WEBHOOK_FORMAT || '',
  community: process.env.NETWATCH_SNMP_COMMUNITY || '',
  smtpPassword: ENV_SMTP_PASSWORD,
  heartbeat: ENV_HEARTBEAT || '',
});
const hub = new SseHub();
let broadcastTimer = null;
let lastBroadcast = 0;

// The snapshot the monitor builds, plus what only this process knows about itself. Streamed
// frames have to carry the same fields as /api/state, or a chip that state put on the page
// would vanish on the next update.
function stateFrame() {
  return `data: ${JSON.stringify({ ...monitor.snapshot(), openToLan: OPEN_TO_LAN })}\n\n`;
}

function broadcast() {
  lastBroadcast = Date.now();
  if (hub.size === 0) return;
  hub.send(stateFrame());
}

function scheduleBroadcast() {
  if (broadcastTimer) return;
  const wait = Math.max(0, 300 - (Date.now() - lastBroadcast));
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    broadcast();
  }, wait);
}

monitor.onChange = scheduleBroadcast;
monitor.start();

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

// The numbers the dashboard draws, in the shape a Prometheus scrape already understands: uptime
// since start, for the last day, week and month. /metrics is a read like /api/state, so the same
// token gate guards it; with no token set, a scraper needs none.
function metricsText() {
  const state = monitor.snapshot();
  const escapeLabel = (value) =>
    String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
  const ratio = (value) => (value == null ? 0 : value / 100);
  const lines = [
    '# HELP netwatch_up 1 when the host answered its last check.',
    '# TYPE netwatch_up gauge',
  ];

  for (const node of state.nodes) {
    if (!node.monitored) continue;
    const labels = `id="${escapeLabel(node.id)}",host="${escapeLabel(node.name)}"`;
    lines.push(`netwatch_up{${labels}} ${node.status === 'online' || node.status === 'degraded' ? 1 : 0}`);
    if (node.latency != null) lines.push(`netwatch_latency_ms{${labels}} ${node.latency}`);
    lines.push(`netwatch_uptime_ratio{${labels}} ${ratio(node.uptime)}`);
    lines.push(`netwatch_uptime_24h_ratio{${labels}} ${ratio(node.uptime24)}`);
    lines.push(`netwatch_uptime_7d_ratio{${labels}} ${ratio(node.uptime7)}`);
    lines.push(`netwatch_uptime_30d_ratio{${labels}} ${ratio(node.uptime30)}`);
    if (node.metrics && Number.isFinite(node.metrics.tlsDaysLeft)) {
      lines.push(`netwatch_tls_expiry_days{${labels}} ${node.metrics.tlsDaysLeft}`);
    }
  }

  lines.push('# HELP netwatch_last_check_timestamp_seconds When the last check finished.');
  lines.push('# TYPE netwatch_last_check_timestamp_seconds gauge');
  lines.push(`netwatch_last_check_timestamp_seconds ${(state.lastCheckAt || 0) / 1000}`);
  lines.push('# HELP netwatch_build_info The version this process is running.');
  lines.push('# TYPE netwatch_build_info gauge');
  lines.push(`netwatch_build_info{version="${escapeLabel(VERSION)}"} 1`);

  // The other half of a monitor's health, and the half a scraper could not see: every check
  // answers, while the alerts pile up in the outbox and the journal stops reaching the disk.
  const alerts = state.alerts || {};
  lines.push('# HELP netwatch_alerts_queued Alerts still owed to a channel that has not taken them.');
  lines.push('# TYPE netwatch_alerts_queued gauge');
  lines.push(`netwatch_alerts_queued ${alerts.queued || 0}`);
  lines.push('# HELP netwatch_alerts_dropped_total Alerts given up on after an hour of trying.');
  lines.push('# TYPE netwatch_alerts_dropped_total counter');
  lines.push(`netwatch_alerts_dropped_total ${alerts.dropped || 0}`);
  lines.push('# HELP netwatch_alerts_last_delivery_timestamp_seconds When an alert last reached a channel, 0 if never.');
  lines.push('# TYPE netwatch_alerts_last_delivery_timestamp_seconds gauge');
  lines.push(`netwatch_alerts_last_delivery_timestamp_seconds ${(alerts.lastDeliveredAt || 0) / 1000}`);
  const journal = state.journal || {};
  lines.push('# HELP netwatch_journal_last_saved_timestamp_seconds When the journal last reached the disk, 0 if never.');
  lines.push('# TYPE netwatch_journal_last_saved_timestamp_seconds gauge');
  lines.push(`netwatch_journal_last_saved_timestamp_seconds ${(journal.lastSavedAt || 0) / 1000}`);
  return `${lines.join('\n')}\n`;
}

async function readJson(req, limit = MAX_BODY) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return null;
  }
}

// Keeps an env MODE override out of the file it was never written to, and swaps the file in
// by rename so an interrupted save cannot leave a half-written topology behind.
function saveConfig() {
  const body = `${JSON.stringify({ ...config, mode: fileMode }, null, 2)}\n`;
  archiveConfig();
  writeConfigFile(body);
}

// The current file, copied aside before a save or a restore replaces it. Named by ISO time with
// the separators flattened, so the names sort in the order they were written.
function archiveConfig() {
  let text;
  try {
    text = fs.readFileSync(CONFIG_PATH);
  } catch {
    return null;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  try {
    fs.mkdirSync(HISTORY_DIR, { recursive: true, mode: 0o700 });
    // A counter with a fixed width, so two saves in the same millisecond still sort in the order
    // they were written instead of arguing about where the dot goes.
    let name = `${stamp}-000.json`;
    for (let n = 1; fs.existsSync(path.join(HISTORY_DIR, name)); n += 1) {
      name = `${stamp}-${String(n).padStart(3, '0')}.json`;
    }
    // The copy holds the same secrets the config does, so it is no more readable than it.
    fs.writeFileSync(path.join(HISTORY_DIR, name), text, { mode: 0o600 });
    pruneHistory();
    return name;
  } catch (err) {
    console.error(`netwatch: could not keep a copy of the previous config (${err.message})`);
    return null;
  }
}

function historyNames() {
  try {
    return fs.readdirSync(HISTORY_DIR).filter((name) => HISTORY_NAME.test(name)).sort();
  } catch {
    return [];
  }
}

function pruneHistory() {
  const names = historyNames();
  for (const name of names.slice(0, Math.max(0, names.length - HISTORY_KEEP))) {
    try {
      fs.unlinkSync(path.join(HISTORY_DIR, name));
    } catch {
      // A copy that will not go is not a reason to fail the save that is waiting.
    }
  }
}

// Newest first, with just enough of each file to recognise it in the dialog.
function listHistory() {
  const versions = [];
  for (const name of historyNames().reverse()) {
    const file = path.join(HISTORY_DIR, name);
    try {
      const stat = fs.statSync(file);
      let title = '';
      let nodes = null;
      let mode = '';
      try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        title = typeof raw.title === 'string' ? raw.title : '';
        nodes = Array.isArray(raw.nodes) ? raw.nodes.length : null;
        mode = typeof raw.mode === 'string' ? raw.mode : '';
      } catch {
        // A copy that no longer parses is still worth listing by its name.
      }
      versions.push({ name, savedAt: stat.mtime.toISOString(), bytes: stat.size, title, nodes, mode });
    } catch {
      // Vanished between readdir and stat: it is simply not a version any more.
    }
  }
  return versions.slice(0, HISTORY_KEEP);
}

function writeConfigFile(body) {
  const temp = `${CONFIG_PATH}.tmp`;
  // A fresh temp file is created with the process umask and the rename carries that mode over,
  // which would quietly undo an operator's chmod on every dashboard edit. The file keeps the
  // mode it has; one that does not exist yet starts private to the service account.
  let mode = 0o640;
  try {
    mode = fs.statSync(CONFIG_PATH).mode & 0o777;
  } catch {
    // First write, or a path that vanished: 0640 is the right default either way.
  }
  fs.writeFileSync(temp, body, { mode });
  fs.chmodSync(temp, mode);
  fs.renameSync(temp, CONFIG_PATH);
}

// A version from the dialog replaces the file and goes through the same adoption a reload uses,
// so the diagram, the loop and the alert settings all agree with what was written. The file it
// replaced is kept first, which makes a restore undoable by restoring again.
async function restoreConfigRoute(req, res) {
  const body = await readJson(req);
  const name = String((body && body.name) || '');
  // The name comes from a browser, so it may only name a file this process wrote.
  if (!HISTORY_NAME.test(name)) return send(res, 400, { error: 'Not a config version this host kept' });

  let text;
  try {
    text = fs.readFileSync(path.join(HISTORY_DIR, name), 'utf8');
  } catch {
    return send(res, 404, { error: 'That version is no longer on disk' });
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return send(res, 422, { problems: [`${name}: ${err.message}`] });
  }
  // The same checks --check runs, so a copy that was fine when it was written but names a relay
  // this process no longer has a password for is refused with the reason.
  const problems = configProblems(parsed);
  if (problems.length) return send(res, 422, { problems });

  archiveConfig();
  try {
    writeConfigFile(text);
  } catch (err) {
    return send(res, 500, { error: `Could not write config: ${err.message}` });
  }

  monitor.describeChange(`Restored ${CONFIG_PATH} from ${name}`);
  const report = reloadConfig();
  if (!report.ok) return send(res, 422, report);
  return send(res, 200, { ...report, restored: name, versions: listHistory(), state: monitor.snapshot() });
}

// The webhook fields from an alerts block, without the rest of it: the import carries these
// over and the secret warning names them.
function webhooksIn(alerts) {
  if (!alerts || typeof alerts !== 'object' || Array.isArray(alerts)) return {};
  const found = {};
  if (typeof alerts.webhook === 'string' && alerts.webhook.trim()) found.webhook = alerts.webhook;
  if (Array.isArray(alerts.webhooks) && alerts.webhooks.length) found.webhooks = alerts.webhooks;
  return found;
}

// A webhook URL can carry a token and an SNMP community is a password of its own, so a config
// others can read is worth saying out loud. install.sh writes it 0640; an older install has it
// 0644, and this is how that shows up. The template in a checkout is 0644 on purpose and
// installs private, so NETWATCH_CONFIG_TEMPLATE=1 says it is not a config in use yet.
function exposedSecrets() {
  if (CONFIG_IS_TEMPLATE) return [];
  const found = [];
  const webhooks = webhooksIn(config.alerts);
  if ('webhook' in webhooks) found.push('alerts.webhook');
  if ('webhooks' in webhooks) found.push('alerts.webhooks');
  if (
    config.heartbeat &&
    typeof config.heartbeat === 'object' &&
    typeof config.heartbeat.url === 'string' &&
    config.heartbeat.url.trim()
  ) {
    found.push('heartbeat.url');
  }
  for (const node of config.nodes || []) {
    const check = node.check || {};
    if (typeof check.community === 'string' && check.community) {
      found.push(`${node.name || node.id}'s SNMP community`);
    }
  }
  if (!found.length) return [];

  let mode;
  try {
    mode = fs.statSync(CONFIG_PATH).mode & 0o777;
  } catch {
    return [];
  }
  // The service group is meant to read it; the world is not.
  if (!(mode & 0o004)) return [];
  return [
    `${found.join(', ')} can be read by others in ${CONFIG_PATH} (${mode.toString(8)}) — chmod 640 it, or move the value to NETWATCH_WEBHOOK / NETWATCH_HEARTBEAT / NETWATCH_SNMP_COMMUNITY`,
  ];
}

// Everything the file can get wrong, phrased so the fix is obvious. `--check` exits on these;
// a normal start prints them and keeps running, because a monitor that refuses to start is
// less useful than one that says what is wrong with the diagram. A reload runs the same checks
// on the file before adopting any of it.
function configProblems(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return ['the config must be a JSON object'];
  }

  const problems = [];
  const nodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  if (!Array.isArray(raw.nodes)) problems.push('"nodes" must be an array');
  if (raw.mode && raw.mode !== 'demo' && raw.mode !== 'live') {
    problems.push(`mode "${raw.mode}" must be demo or live`);
  }
  // The external heartbeat is checked here too, so --check and a reload refuse a URL no
  // transport can reach or an interval the timer would ignore.
  if (raw.heartbeat != null) {
    const problem = heartbeatProblem(raw.heartbeat);
    if (problem) problems.push(problem);
  }
  // The webhook is checked here too, so a hand edit that reload would otherwise adopt cannot
  // leave a monitor that believes it will deliver to a URL no transport can reach.
  if (raw.alerts != null) {
    const alerts = raw.alerts;
    if (typeof alerts !== 'object' || Array.isArray(alerts)) {
      problems.push('"alerts" must be an object');
    } else {
      const webhook = alerts.webhook;
      const badWebhook =
        typeof webhook === 'string'
          ? Boolean(webhook.trim()) && !/^https?:\/\//i.test(webhook.trim())
          : webhook != null;
      if (badWebhook) problems.push('alerts.webhook must be an http or https URL');
      let webhookCount = typeof webhook === 'string' && webhook.trim() ? 1 : 0;
      if (alerts.webhooks != null) {
        if (!Array.isArray(alerts.webhooks)) {
          problems.push('alerts.webhooks must be an array');
        } else {
          const webhookIds = new Set();
          for (const [index, entry] of alerts.webhooks.entries()) {
            const where = `alerts.webhooks[${index}]`;
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
              problems.push(`${where} must be an object with id, name and url`);
              continue;
            }
            webhookCount += 1;
            if (
              typeof entry.id !== 'string' ||
              !/^[A-Za-z0-9_-]{1,32}$/.test(entry.id) ||
              entry.id === 'default'
            ) {
              problems.push(`${where} needs an id of 1 to 32 letters, digits, - or _ that is not "default"`);
            } else if (webhookIds.has(entry.id)) {
              problems.push(`${where} repeats the id "${entry.id}"`);
            } else {
              webhookIds.add(entry.id);
            }
            if (
              entry.name != null &&
              (typeof entry.name !== 'string' || !entry.name.trim() || entry.name.trim().length > 40)
            ) {
              problems.push(`${where} needs a name of 1 to 40 characters`);
            }
            if (typeof entry.url !== 'string' || !/^https?:\/\//i.test(entry.url.trim())) {
              problems.push(`${where} needs an http or https url`);
            }
            if (!webhookFormat(entry.format)) {
              problems.push(`${where}.format must be one of ${WEBHOOK_FORMATS.join(', ')}`);
            }
          }
          if (webhookCount > MAX_WEBHOOKS) {
            problems.push(`alerts.webhooks names more than ${MAX_WEBHOOKS} targets in total`);
          }
        }
      }
      if (alerts.repeatMs != null && !validRepeatMs(alerts.repeatMs)) {
        problems.push('alerts.repeatMs must be 0, or a whole number of milliseconds from 60000 to 604800000');
      }
      if (
        alerts.degradedMs != null &&
        (!Number.isInteger(alerts.degradedMs) || alerts.degradedMs < 0 || alerts.degradedMs > 86400000)
      ) {
        problems.push('alerts.degradedMs must be a whole number of milliseconds from 0 to 86400000');
      }
      if (
        alerts.downAfter != null && !validDownAfter(alerts.downAfter)
      ) {
        problems.push('alerts.downAfter must be a whole number of checks from 1 to 10');
      }
      if (alerts.email != null) {
        // Checked against the environment password, because a block that names a user without
        // one would start a monitor that believes it can sign in.
        problems.push(...readEmailSettings(alerts.email, ENV_SMTP_PASSWORD).problems);
      }
    }
  }

  const byId = new Map();
  for (const node of nodes) {
    if (!node || typeof node !== 'object') {
      problems.push('a node entry is not an object');
      continue;
    }
    const id = typeof node.id === 'string' ? node.id : '';
    if (!id) {
      problems.push(`node "${node.name || '?'}" has no id`);
    } else if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      problems.push(`node id "${id}" may only use letters, digits, - and _ (max 64 characters)`);
    } else if (byId.has(id)) {
      problems.push(`node id "${id}" is used twice`);
    } else {
      byId.set(id, node);
    }
    if (typeof node.name !== 'string' || node.name.trim().length < 1 || node.name.trim().length > 40) {
      problems.push(`node "${id || '?'}" needs a name of 1 to 40 characters`);
    }
    if (node.kind && !KINDS.has(node.kind)) {
      problems.push(`node "${id || '?'}" has kind "${node.kind}", which is not one of ${[...KINDS].join(', ')}`);
    }
    if (node.downAfter != null && !validDownAfter(node.downAfter)) {
      problems.push(`node "${id || '?'}" downAfter must be a whole number of checks from 1 to 10`);
    }
    if (node.check) problems.push(...checkProblems(id, node.check));
  }

  for (const node of byId.values()) {
    if (node.parent && !byId.has(node.parent)) {
      problems.push(`node "${node.id}" hangs under "${node.parent}", which does not exist`);
    }
  }

  // Planned maintenance windows live in the config so a hand edit and the dashboard are the same
  // kind of change, and a reload adopts them without a restart.
  if (raw.maintenance != null) {
    if (!Array.isArray(raw.maintenance)) {
      problems.push('"maintenance" must be an array');
    } else {
      if (raw.maintenance.length > 50) problems.push('"maintenance" holds at most 50 windows');
      const windowIds = new Set();
      for (const [index, window] of raw.maintenance.entries()) {
        const where = `maintenance[${index}]`;
        if (!window || typeof window !== 'object' || Array.isArray(window)) {
          problems.push(`${where} must be an object`);
          continue;
        }
        if (typeof window.id !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(window.id)) {
          problems.push(`${where} needs an id of 1 to 32 letters, digits, - or _`);
        } else if (windowIds.has(window.id)) {
          problems.push(`${where} repeats the id "${window.id}"`);
        } else {
          windowIds.add(window.id);
        }
        const start = typeof window.start === 'number' ? window.start : Date.parse(window.start);
        const end = typeof window.end === 'number' ? window.end : Date.parse(window.end);
        if (!Number.isFinite(start)) problems.push(`${where}.start must be a date and time`);
        if (!Number.isFinite(end)) problems.push(`${where}.end must be a date and time`);
        if (Number.isFinite(start) && Number.isFinite(end) && end <= start) {
          problems.push(`${where}.end must be after its start`);
        }
        const repeat = window.repeat == null || window.repeat === '' ? null : window.repeat;
        const limit = repeat ? repeatLimit(repeat) : null;
        if (repeat && !limit) {
          problems.push(`${where}.repeat must be "daily" or "weekly"`);
        } else if (
          limit &&
          Number.isFinite(start) &&
          Number.isFinite(end) &&
          end > start &&
          end - start >= limit.ms
        ) {
          problems.push(`${where} must last less than ${limit.text}`);
        }
        if (window.until != null) {
          if (repeat == null) {
            problems.push(`${where}.until needs a repeat`);
          } else {
            const until = typeof window.until === 'number' ? window.until : Date.parse(window.until);
            if (!Number.isFinite(until)) problems.push(`${where}.until must be a date and time`);
            else if (Number.isFinite(start) && until <= start) {
              problems.push(`${where}.until must be after its start`);
            }
          }
        }
        if (window.note != null && (typeof window.note !== 'string' || window.note.length > 80)) {
          problems.push(`${where}.note must be text up to 80 characters`);
        }
        if (window.nodes != null) {
          if (!Array.isArray(window.nodes)) {
            problems.push(`${where}.nodes must be a list of node ids`);
          } else {
            for (const id of window.nodes) {
              if (typeof id !== 'string' || !byId.has(id)) {
                problems.push(`${where} names "${id}", which is not a node id`);
              }
            }
          }
        }
      }
    }
  }

  const reported = new Set();
  for (const node of byId.values()) {
    const path = [];
    const seen = new Set();
    let cursor = node;
    while (cursor) {
      if (seen.has(cursor.id)) {
        const loop = path.slice(path.indexOf(cursor.id)).sort();
        const key = loop.join('>');
        if (!reported.has(key)) {
          reported.add(key);
          problems.push(`nodes ${loop.map((id) => `"${id}"`).join(' and ')} form a parent cycle`);
        }
        break;
      }
      seen.add(cursor.id);
      path.push(cursor.id);
      cursor = byId.get(cursor.parent);
    }
  }
  return problems;
}

function checkProblems(id, check) {
  const type = String(check.type || '');
  if (!['tcp', 'ping', 'snmp', 'http', 'dns'].includes(type)) {
    return [`node "${id}" has check type "${type}", which is not tcp, ping, snmp, http or dns`];
  }

  const problems = [];
  if (type === 'http') {
    if (!/^https?:\/\//i.test(String(check.url || ''))) problems.push(`node "${id}" needs an http or https url to check`);
  } else if (!HOST_PATTERN.test(String(check.host || ''))) {
    problems.push(`node "${id}" needs a hostname or IP address to check`);
  }
  if (type === 'dns' && check.server != null && !HOST_PATTERN.test(String(check.server))) {
    problems.push(`node "${id}" needs a nameserver address for its dns check`);
  }
  const expect = check.expect;
  if (expect && type === 'dns') {
    if (typeof expect !== 'string' || !HOST_PATTERN.test(expect)) {
      problems.push(`node "${id}" expects an address for its dns check`);
    }
  } else if (expect && type !== 'http') {
    problems.push(`node "${id}" has an expect block, which only http checks use`);
  } else if (expect && expect.status != null && !(Number.isInteger(expect.status) && expect.status >= 100 && expect.status <= 599)) {
    problems.push(`node "${id}" expects a status outside 100 to 599`);
  } else if (expect && expect.contains != null && typeof expect.contains !== 'string') {
    problems.push(`node "${id}" expects body text that is not a string`);
  }
  const port = check.port;
  if (type === 'tcp' && !(Number.isInteger(port) && port > 0 && port <= 65535)) {
    problems.push(`node "${id}" needs a TCP port between 1 and 65535`);
  }
  if (type === 'snmp' && port != null && !(Number.isInteger(port) && port > 0 && port <= 65535)) {
    problems.push(`node "${id}" has an SNMP port outside 1 to 65535`);
  }
  if (check.oids != null && type !== 'snmp') {
    problems.push(`node "${id}" has extra OIDs, which only snmp checks use`);
  } else if (type === 'snmp' && check.oids != null) {
    const extra = check.oids;
    const labels =
      extra && typeof extra === 'object' && !Array.isArray(extra) ? Object.keys(extra) : null;
    if (!labels) {
      problems.push(`node "${id}" needs extra OIDs as a map of label to OID`);
    } else if (!labels.length) {
      problems.push(`node "${id}" has an empty extra OIDs map`);
    } else if (labels.length > MAX_EXTRA_OIDS) {
      problems.push(`node "${id}" has more than ${MAX_EXTRA_OIDS} extra OIDs`);
    } else {
      for (const label of labels) {
        if (!label.trim() || label.length > 24) {
          problems.push(`node "${id}" needs an extra OID label of 1 to 24 characters`);
        }
        const entry = extra[label];
        const spec = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : null;
        const oid = spec ? spec.oid : entry;
        if (typeof oid !== 'string' || !OID_PATTERN.test(oid)) {
          problems.push(`node "${id}" has an extra OID "${oid}" that is not a dotted number`);
        }
        if (spec && !(typeof spec.above === 'number' && Number.isFinite(spec.above))) {
          problems.push(`node "${id}" needs a number for "above" on its extra OID "${label}"`);
        }
      }
    }
  }
  return problems;
}

// Where a node's SNMP check points, with the same fallbacks the checker uses: port 161, the
// environment's community when the config has none, and the config's timeout.
function snmpTarget(check) {
  return {
    host: check.host,
    port: Number(check.port) || 161,
    community: check.community || process.env.NETWATCH_SNMP_COMMUNITY || 'public',
    version: check.version,
    timeoutMs: Number(config.timeoutMs) || 3000,
  };
}

// One host's subtree, read object by object, so an operator can see what an agent offers before
// deciding what the dashboard should read from it. It talks to the device even in demo mode, as
// --probe does, because the device's answer is the whole point.
async function walkConfig(id, rootOid) {
  const node = id ? config.nodes.find((entry) => entry && entry.id === id) : null;
  if (!node) {
    console.error(
      id ? `${CONFIG_PATH}: no node "${id}"` : 'usage: node server.js --snmp-walk <node id> [root OID]',
    );
    return 1;
  }
  const check = node.check || {};
  if (check.type !== 'snmp') {
    console.error(`${node.name} (${node.id}) has no SNMP check to walk`);
    return 1;
  }

  const target = snmpTarget(check);
  const root = rootOid || WALK_ROOT;
  const result = await snmpWalk({ ...target, root });
  if (!result.ok) {
    console.error(`✗ ${node.name} (${target.host}:${target.port}) — ${result.error}`);
    return 1;
  }

  // The community is left out on purpose: it is the config's secret, and this output is made to be
  // pasted somewhere.
  console.log(`${node.name} — ${target.host}:${target.port}, SNMPv${check.version === '1' ? '1' : '2c'}, from ${root}`);
  for (const { oid, value } of result.objects) {
    // Text is quoted so an empty value and its edges are visible; binary carries the prefix that
    // says it is not a name.
    let shown = value;
    if (typeof value === 'string') shown = JSON.stringify(value);
    else if (value && typeof value === 'object') shown = `0x${value.hex}`;
    console.log(`${oid} = ${shown}`);
  }
  const count = result.objects.length;
  if (!count) console.log(`no objects answered under ${root}`);
  else if (result.truncated) console.log(`${count} objects, stopped at the limit — pass a narrower root OID to see further`);
  else console.log(`${count} object${count === 1 ? '' : 's'}`);
  return 0;
}

// A page waits on this route, and each object may take the check's timeout. The whole walk gets
// 15 seconds: enough for a LAN agent's MIB-II subtree, short enough that a sick device cannot pin
// the request. A longer read belongs in --snmp-walk, which no page is waiting on.
const WALK_BUDGET_MS = 15000;

// The Walk button in a host's editor: the same read --snmp-walk makes, but it reads the saved
// check, so the address it names is the one the monitor uses. Values leave as text because a page
// shows lines; binary keeps its 0x prefix so a MAC address is not shown as a name.
async function walkRoute(req, res) {
  const body = await readJson(req);
  const id = String((body && body.node) || '');
  const node = config.nodes.find((entry) => entry && entry.id === id);
  if (!node) return send(res, 404, { error: 'Node not found' });
  const check = node.check || {};
  if (check.type !== 'snmp') return send(res, 400, { error: `${node.name} has no SNMP check` });

  const target = snmpTarget(check);
  const result = await snmpWalk({ ...target, root: WALK_ROOT, budgetMs: WALK_BUDGET_MS });
  if (!result.ok) return send(res, 502, { error: result.error });

  return send(res, 200, {
    address: `${target.host}:${target.port}`,
    truncated: result.truncated,
    objects: result.objects.map(({ oid, value }) => ({ oid, value: valueText(value) })),
  });
}

// The Walk button lists what a device holds, and this is how one of those OIDs joins the check
// without a hand edit: the label is what the card calls the reading, and the OID is read with the
// fixed three. It is a request of its own because the editor's Save owns the fields it shows, and
// this changes the map the editor deliberately keeps as it is.
async function addOidRoute(req, res, id) {
  const body = await readJson(req);
  if (!body || typeof body !== 'object') return send(res, 400, { error: 'Invalid JSON body' });

  const node = config.nodes.find((entry) => entry && entry.id === id);
  if (!node) return send(res, 404, { error: 'Node not found' });
  if (!node.check || node.check.type !== 'snmp') {
    return send(res, 400, { error: `${node.name} has no SNMP check` });
  }

  const label = String(body.label == null ? '' : body.label).trim();
  const oid = String(body.oid == null ? '' : body.oid).trim();
  if (!label || label.length > 24) {
    return send(res, 400, { error: 'Label must be between 1 and 24 characters' });
  }
  if (!OID_PATTERN.test(oid)) return send(res, 400, { error: 'OID must be a dotted number' });

  const extra =
    node.check.oids && typeof node.check.oids === 'object' && !Array.isArray(node.check.oids)
      ? node.check.oids
      : {};
  // A label is the card's name for the reading, so a second OID under one would hide the first,
  // and a second label for one OID would read the same object twice.
  if (Object.hasOwn(extra, label)) {
    return send(res, 400, { error: `An OID is already read as "${label}"` });
  }
  const same = Object.entries(extra).find(
    ([, spec]) => (typeof spec === 'string' ? spec : spec && spec.oid) === oid,
  );
  if (same) return send(res, 400, { error: `That OID is already read as "${same[0]}"` });
  // The cap keeps the reply inside what a small agent will send, which is why they ride in one GET.
  if (Object.keys(extra).length >= MAX_EXTRA_OIDS) {
    return send(res, 400, { error: `An SNMP check reads at most ${MAX_EXTRA_OIDS} extra OIDs` });
  }

  const saved = snapshotNodes();
  // A new check object rather than an edit in place: the monitor holds the check it was given, and
  // a save that fails has to put back the one that was there.
  node.check = { ...node.check, oids: { ...extra, [label]: oid } };
  try {
    saveConfig();
  } catch (err) {
    restoreNodes(saved);
    return send(res, 500, { error: `Could not save config: ${err.message}` });
  }

  // The same host with one more reading: its counters, history and stretch clocks stay. Re-pointing
  // a host is what updateNode resets.
  monitor.setCheck(id, node.check);
  monitor.describeChange(`${node.name} now also reads ${label} (${oid})`, id);
  return send(res, 200, monitor.snapshot());
}

// A label can point at the wrong OID — a typo, or a column the device moved — and the panel's list
// of the check's own readings is where that is fixed: PUT reads the same label from another OID,
// DELETE takes the reading out. Both are requests of their own for the reason Add is: the editor's
// Save owns the fields it shows, and keeps this map as it finds it.
async function changeOidRoute(req, res, id, label) {
  const node = config.nodes.find((entry) => entry && entry.id === id);
  if (!node) return send(res, 404, { error: 'Node not found' });
  if (!node.check || node.check.type !== 'snmp') {
    return send(res, 400, { error: `${node.name} has no SNMP check` });
  }

  const extra =
    node.check.oids && typeof node.check.oids === 'object' && !Array.isArray(node.check.oids)
      ? node.check.oids
      : {};
  if (!Object.hasOwn(extra, label)) {
    return send(res, 404, { error: `No extra OID is read as "${label}"` });
  }

  // A PUT names the OID to read, the number it warns above, or both; a DELETE names neither, and
  // its own method says what to do with the label.
  let entry;
  let wording = null;
  if (req.method === 'PUT') {
    const body = await readJson(req);
    if (!body || typeof body !== 'object') return send(res, 400, { error: 'Invalid JSON body' });
    const hasOid = 'oid' in body;
    const hasAbove = 'above' in body;
    if (!hasOid && !hasAbove) return send(res, 400, { error: 'Name an OID or a limit' });

    let oid;
    if (hasOid) {
      oid = String(body.oid == null ? '' : body.oid).trim();
      if (!OID_PATTERN.test(oid)) return send(res, 400, { error: 'OID must be a dotted number' });
      // One object, one label: a second label for this OID would read the same object twice.
      const same = Object.entries(extra).find(
        ([other, spec]) => other !== label && (typeof spec === 'string' ? spec : spec && spec.oid) === oid,
      );
      if (same) return send(res, 400, { error: `That OID is already read as "${same[0]}"` });
    }

    // null is how the panel clears a limit, and the config accepts nothing else but a number.
    const above = body.above;
    if (hasAbove && above !== null && !(typeof above === 'number' && Number.isFinite(above))) {
      return send(res, 400, { error: 'Limit must be a number' });
    }

    const saved = extra[label];
    const spec = saved && typeof saved === 'object' && !Array.isArray(saved) ? { ...saved } : { oid: saved };
    if (hasOid) spec.oid = oid;
    if (hasAbove) {
      if (above === null) delete spec.above;
      else spec.above = above;
    }
    // The limit belongs to the label — it is what the card warns about — so a new OID keeps it,
    // and the entry goes back to a bare OID once the limit is cleared.
    entry = spec.above === undefined ? spec.oid : spec;

    if (hasOid) wording = `${node.name} now reads ${label} (${oid})`;
    else if (above === null) wording = `${node.name} no longer limits ${label}`;
    else wording = `${node.name} warns above ${above} for ${label}`;
  }

  const next = { ...extra };
  if (entry === undefined) delete next[label];
  else next[label] = entry;

  const saved = snapshotNodes();
  // A new check object rather than an edit in place: a save that fails has to put back the one
  // the monitor is still reading.
  node.check = { ...node.check };
  // The config refuses an empty map, so the last removal drops the field with it.
  if (Object.keys(next).length) node.check.oids = next;
  else delete node.check.oids;
  try {
    saveConfig();
  } catch (err) {
    restoreNodes(saved);
    return send(res, 500, { error: `Could not save config: ${err.message}` });
  }

  // The same host, reading one OID more or less: its counters, history and stretch clocks stay.
  monitor.setCheck(id, node.check);
  if (entry === undefined) monitor.describeChange(`${node.name} no longer reads ${label}`, id);
  // Every PUT names what it did above, so the wording is always there when an entry comes back.
  else monitor.describeChange(wording, id);
  return send(res, 200, monitor.snapshot());
}

// One live pass over every configured host, so a config can be checked against reality before
// a daemon is started. Alerts stay off: a probe must never page anyone.
async function probeConfig() {
  const probe = new Monitor({ ...config, mode: 'live', alerts: {} }, null, {});
  const runtimes = [...probe.runtimes.values()].filter((runtime) => runtime.check);
  if (!runtimes.length) {
    console.log(`${CONFIG_PATH}: no hosts to probe`);
    return 0;
  }

  await Promise.all(runtimes.map((runtime) => probe.run(runtime)));

  const hosts = probe.snapshot().nodes.filter((node) => node.monitored);
  let failed = 0;
  for (const node of hosts) {
    const down = node.status === 'offline';
    if (down) failed += 1;
    let detail = 'answered';
    if (down) detail = node.error || 'no response';
    else if (node.latency != null) detail = `${Math.round(node.latency)} ms`;
    console.log(`${down ? '✗' : '✓'} ${node.name} (${node.address}) — ${detail}`);
  }
  console.log(`${CONFIG_PATH}: ${hosts.length - failed}/${hosts.length} hosts answered`);
  return failed;
}

function slugId(name, taken) {
  const base =
    String(name)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'host';
  let id = base;
  let n = 2;
  while (taken.has(id)) {
    id = `${base}-${n}`;
    n += 1;
  }
  return id;
}

function defaultParent(nodes) {
  const infra = nodes.filter((node) => !node.check);
  if (!infra.length) return null;
  return infra.reduce((deepest, node) => ((node.tier ?? 0) >= (deepest.tier ?? 0) ? node : deepest)).id;
}

function buildCheck(body) {
  const type = String(body.type || '').toLowerCase();
  const address = String(body.address || '').trim();
  const slowMs = body.slowMs == null || body.slowMs === '' ? 0 : Number(body.slowMs);
  if (!Number.isFinite(slowMs) || slowMs < 0) {
    return { error: 'Slow threshold must be a number of milliseconds' };
  }

  if (!address) return { error: 'Address is required' };
  if (address.startsWith('-')) return { error: 'Address must not start with "-"' };

  let expect;
  // A dns check expects an address rather than a status or body text, and is built below.
  if (type !== 'dns' && body.expect != null && body.expect !== '') {
    if (typeof body.expect !== 'object' || Array.isArray(body.expect)) {
      return { error: 'Expect must be an object with status or contains' };
    }
    expect = {};
    if (body.expect.status != null && body.expect.status !== '') {
      const status = Number(body.expect.status);
      if (!Number.isInteger(status) || status < 100 || status > 599) {
        return { error: 'Expected status must be between 100 and 599' };
      }
      expect.status = status;
    }
    if (body.expect.contains != null && body.expect.contains !== '') {
      expect.contains = String(body.expect.contains);
    }
    if (!Object.keys(expect).length) expect = undefined;
  }
  if (expect && type !== 'http' && !(type === '' && /^https?:\/\//i.test(address))) {
    return { error: 'Only http checks take an expect block' };
  }

  if (type === 'ping') {
    if (!HOST_PATTERN.test(address)) return { error: 'Ping needs a hostname or IP address' };
    return { check: { type: 'ping', host: address, slowMs: slowMs || 120 } };
  }

  if (type === 'dns') {
    if (!HOST_PATTERN.test(address)) return { error: 'DNS needs a hostname or IP address to look up' };
    const check = { type: 'dns', host: address, slowMs: slowMs || 100 };
    // Neither has a field in the dashboard: a check that names its own resolver or the answer it
    // wants is a hand edit, so these are only set when the caller actually passes them.
    if (body.server != null && body.server !== '') {
      const server = String(body.server).trim();
      if (!HOST_PATTERN.test(server)) return { error: 'DNS nameserver must be a hostname or IP address' };
      check.server = server;
    }
    if (body.expect != null && body.expect !== '') {
      const want = String(body.expect).trim();
      if (!HOST_PATTERN.test(want)) return { error: 'DNS expected answer must be a hostname or IP address' };
      check.expect = want;
    }
    return { check };
  }

  if (type === 'snmp') {
    if (!HOST_PATTERN.test(address)) return { error: 'SNMP needs a hostname or IP address' };
    const community = String(body.community || '').trim() || 'public';
    if (community.length > 64 || /\s/.test(community)) {
      return { error: 'Community must be 1–64 characters without spaces' };
    }
    const port = body.port === '' || body.port == null ? 161 : Number(body.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { error: 'SNMP port must be between 1 and 65535' };
    }
    return {
      check: {
        type: 'snmp',
        host: address,
        port,
        community,
        version: String(body.version || '2c') === '1' ? '1' : '2c',
        slowMs: slowMs || 200,
      },
    };
  }

  if (type === 'http' || (!type && /^https?:\/\//i.test(address))) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(address) && !/^https?:\/\//i.test(address)) {
      return { error: 'Only http and https URLs are supported' };
    }
    const raw = /^https?:\/\//i.test(address) ? address : `http://${address}`;
    let url;
    try {
      url = new URL(raw);
    } catch {
      return { error: 'That URL looks invalid' };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { error: 'Only http and https URLs are supported' };
    }
    return {
      check: { type: 'http', url: url.toString(), slowMs: slowMs || 150, ...(expect ? { expect } : {}) },
    };
  }

  if (!HOST_PATTERN.test(address)) return { error: 'Address must be a hostname or IP address' };
  const port = Number(body.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { error: 'Port must be between 1 and 65535' };
  }
  return { check: { type: 'tcp', host: address, port, slowMs: slowMs || 120 } };
}

function muteMinutes(body) {
  const minutes = Number(body && body.minutes);
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) return null;
  return minutes;
}

// The count of failed checks before a down page is allowed to be: one to ten, whole numbers only.
function validDownAfter(value) {
  return Number.isInteger(value) && value >= 1 && value <= 10;
}

// Repeat while down: zero switches it off; anything else is one minute to one week.
function validRepeatMs(value) {
  return Number.isInteger(value) && (value === 0 || (value >= 60000 && value <= 604800000));
}

// A host's own count of failed checks before a down page. An empty value clears it back to
// alerts.downAfter; anything else has to be a whole number of checks from 1 to 10.
function downAfterValue(value) {
  if (value == null || value === '') return { value: null };
  const checks = Number(value);
  if (!validDownAfter(checks)) return { error: 'Down after must be a whole number of checks from 1 to 10' };
  return { value: checks };
}

async function addHost(req, res) {
  const body = await readJson(req);
  if (!body || typeof body !== 'object') return send(res, 400, { error: 'Invalid JSON body' });

  const name = String(body.name || '').trim();
  if (name.length < 1 || name.length > 40) {
    return send(res, 400, { error: 'Name must be between 1 and 40 characters' });
  }

  const built = buildCheck(body);
  if (built.error) return send(res, 400, { error: built.error });

  const parent = body.parent ? String(body.parent) : null;
  const ids = new Set(config.nodes.map((node) => node.id));
  if (parent && !ids.has(parent)) return send(res, 400, { error: 'Unknown parent node' });

  const downAfter = 'downAfter' in body ? downAfterValue(body.downAfter) : { value: null };
  if (downAfter.error) return send(res, 400, { error: downAfter.error });

  const node = {
    id: slugId(name, ids),
    name,
    kind: 'server',
    parent: parent || defaultParent(config.nodes),
    detail: String(body.detail || '').trim().slice(0, 80),
    check: built.check,
  };
  if (downAfter.value != null) node.downAfter = downAfter.value;

  config.nodes.push(node);
  retier();
  try {
    saveConfig();
  } catch (err) {
    config.nodes.pop();
    return send(res, 500, { error: `Could not save config: ${err.message}` });
  }

  monitor.addNode(node);
  return send(res, 201, monitor.snapshot());
}

// Diagram rows follow depth, so a moved node takes its children down with it.
function retier() {
  const byId = new Map(config.nodes.map((node) => [node.id, node]));
  for (const node of config.nodes) {
    let depth = 0;
    let cursor = node;
    const seen = new Set();
    while (cursor.parent && byId.has(cursor.parent) && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      cursor = byId.get(cursor.parent);
      depth += 1;
    }
    node.tier = depth;
  }
}

function childrenOf(id) {
  const found = new Set();
  let grew = true;
  while (grew) {
    grew = false;
    for (const node of config.nodes) {
      if (found.has(node.id)) continue;
      if (node.parent === id || (node.parent && found.has(node.parent))) {
        found.add(node.id);
        grew = true;
      }
    }
  }
  return [...found];
}

// The monitor holds references to these node objects, so a failed config write has to
// put the same objects back rather than reloading the file.
function snapshotNodes() {
  return {
    order: config.nodes.slice(),
    copies: config.nodes.map((node) => ({ node, copy: { ...node } })),
  };
}

function restoreNodes(saved) {
  config.nodes.length = 0;
  config.nodes.push(...saved.order);
  for (const { node, copy } of saved.copies) {
    for (const key of Object.keys(node)) {
      if (!(key in copy)) delete node[key];
    }
    Object.assign(node, copy);
  }
}

function parentProblem(parentId, id) {
  if (!parentId) return null;
  if (parentId === id) return 'A node cannot hang under itself';
  if (!config.nodes.some((node) => node.id === parentId)) return 'Unknown parent node';
  if (childrenOf(id).includes(parentId)) return 'That would put a loop in the topology';
  return null;
}

function parentLabel(parentId) {
  const parent = config.nodes.find((node) => node.id === parentId);
  return parent ? parent.name : 'the top level';
}

async function addNode(req, res) {
  const body = await readJson(req);
  if (!body || typeof body !== 'object') return send(res, 400, { error: 'Invalid JSON body' });

  const name = String(body.name || '').trim();
  if (name.length < 1 || name.length > 40) {
    return send(res, 400, { error: 'Name must be between 1 and 40 characters' });
  }

  const kind = String(body.kind || '').toLowerCase();
  if (!INFRA_KINDS.includes(kind)) {
    return send(res, 400, { error: 'Kind must be cloud, firewall or switch' });
  }

  const parent = body.parent ? String(body.parent) : null;
  if (parent && !config.nodes.some((node) => node.id === parent)) {
    return send(res, 400, { error: 'Unknown parent node' });
  }

  const saved = snapshotNodes();
  const node = {
    id: slugId(name, new Set(config.nodes.map((entry) => entry.id))),
    name,
    kind,
    detail: String(body.detail || '').trim().slice(0, 80),
  };
  if (parent) node.parent = parent;

  config.nodes.push(node);
  retier();
  try {
    saveConfig();
  } catch (err) {
    restoreNodes(saved);
    return send(res, 500, { error: `Could not save config: ${err.message}` });
  }

  monitor.addNode(node);
  return send(res, 201, monitor.snapshot());
}

async function editNode(req, res, id) {
  const body = await readJson(req);
  if (!body || typeof body !== 'object') return send(res, 400, { error: 'Invalid JSON body' });

  const node = config.nodes.find((entry) => entry.id === id);
  if (!node) return send(res, 404, { error: 'Node not found' });

  // Validate everything before touching the node, so a rejected request changes nothing.
  const changes = {};

  if ('parent' in body) {
    const parent = body.parent ? String(body.parent) : null;
    const problem = parentProblem(parent, id);
    if (problem) return send(res, 400, { error: problem });
    changes.parent = parent;
  }

  if ('name' in body) {
    const name = String(body.name || '').trim();
    if (name.length < 1 || name.length > 40) {
      return send(res, 400, { error: 'Name must be between 1 and 40 characters' });
    }
    changes.name = name;
  }

  if ('detail' in body) changes.detail = String(body.detail || '').trim().slice(0, 80);

  if ('downAfter' in body) {
    const downAfter = downAfterValue(body.downAfter);
    if (downAfter.error) return send(res, 400, { error: downAfter.error });
    changes.downAfter = downAfter.value;
  }

  if (!node.check && 'kind' in body) {
    const kind = String(body.kind || '').toLowerCase();
    if (!INFRA_KINDS.includes(kind)) {
      return send(res, 400, { error: 'Kind must be cloud, firewall or switch' });
    }
    changes.kind = kind;
  }

  // A node on the diagram can start being checked from its own editor, and a checked host can
  // stop: an empty type is the "no check" choice, and anything else builds the check a host edit
  // builds. Either way the node keeps its place in the tree.
  if ('type' in body && String(body.type || '') === '') {
    if (node.check) changes.clearCheck = true;
  } else if ('type' in body || 'address' in body) {
    const targetType = String(body.type || (node.check && node.check.type) || '').toLowerCase();
    // A dns check's nameserver and expected answer are only meaningful while the check stays a
    // dns one, so an edit keeps what the file already says — and drops them when the type moves.
    const keepDns = targetType === 'dns' && Boolean(node.check) && node.check.type === 'dns';
    // Keep settings the editor does not show, so changing a port cannot reset them.
    const built = buildCheck({
      ...body,
      ...(keepDns ? { server: body.server ?? node.check.server, expect: body.expect ?? node.check.expect } : {}),
      community: body.community || (node.check && node.check.community),
      version: body.version || (node.check && node.check.version),
    });
    if (built.error) return send(res, 400, { error: built.error });
    // The editor has no field for extra OIDs, so an edit keeps the map already in the file.
    if (built.check.type === 'snmp' && node.check && node.check.type === 'snmp' && node.check.oids) {
      built.check.oids = node.check.oids;
    }
    changes.check = built.check;
  }

  if (!Object.keys(changes).length) return send(res, 400, { error: 'Nothing to change' });

  const saved = snapshotNodes();
  const before = {
    name: node.name,
    kind: node.kind,
    detail: node.detail,
    parent: node.parent || null,
    downAfter: Number.isInteger(node.downAfter) ? node.downAfter : null,
  };
  if ('name' in changes) node.name = changes.name;
  if ('detail' in changes) node.detail = changes.detail;
  if ('kind' in changes) node.kind = changes.kind;
  if ('parent' in changes) {
    if (changes.parent) node.parent = changes.parent;
    else delete node.parent;
  }
  if (changes.clearCheck) {
    delete node.check;
    // A count of failed checks means nothing without a check to fail.
    delete node.downAfter;
  } else {
    if ('check' in changes) node.check = changes.check;
    if ('downAfter' in changes) {
      if (changes.downAfter == null) delete node.downAfter;
      else node.downAfter = changes.downAfter;
    }
  }

  retier();
  try {
    saveConfig();
  } catch (err) {
    restoreNodes(saved);
    return send(res, 500, { error: `Could not save config: ${err.message}` });
  }

  if (changes.clearCheck) {
    // The node stays on the diagram and stops being watched: the same pair a reload runs when a
    // host loses its check in the file.
    monitor.removeNode(id);
    monitor.addNode(node);
  } else if ('check' in changes) {
    monitor.updateNode(id, node.check);
  }
  // The editor always sends every field, so note only what actually differs.
  const notes = [];
  if (changes.name && changes.name !== before.name) notes.push(`renamed to ${node.name}`);
  if (changes.kind && changes.kind !== before.kind) {
    notes.push(node.kind === 'cloud' ? 'now the WAN cloud' : `now a ${node.kind}`);
  }
  if ('detail' in changes && changes.detail !== before.detail) {
    notes.push(node.detail ? `note "${node.detail}"` : 'note cleared');
  }
  if ('parent' in changes && changes.parent !== before.parent) {
    notes.push(`moved under ${parentLabel(changes.parent)}`);
  }
  if (!changes.clearCheck && 'downAfter' in changes) {
    const now = Number.isInteger(node.downAfter) ? node.downAfter : null;
    if (now !== before.downAfter) {
      notes.push(now == null ? 'down after follows the alert setting' : `down after ${now} failed checks`);
    }
  }
  if (changes.clearCheck) {
    notes.push('no longer checked');
  } else if ('check' in changes) {
    notes.push(`now checks ${node.check.host || node.check.url}${node.check.port ? `:${node.check.port}` : ''}`);
  }
  if (notes.length) monitor.describeChange(`${before.name} ${notes.join(', ')}`, id);
  return send(res, 200, monitor.snapshot());
}

function removeNodeRoute(res, id, mode) {
  const node = config.nodes.find((entry) => entry.id === id);
  if (!node) return send(res, 404, { error: 'Node not found' });
  if (mode && mode !== 'keep' && mode !== 'subtree') {
    return send(res, 400, { error: 'mode must be keep or subtree' });
  }

  const children = childrenOf(id);
  if (children.length && !mode) {
    return send(res, 409, {
      error: `${node.name} still has ${children.length} node${children.length === 1 ? '' : 's'} attached`,
      children,
    });
  }

  const saved = snapshotNodes();
  const removing = mode === 'subtree' ? [id, ...children] : [id];

  if (mode !== 'subtree') {
    for (const child of config.nodes.filter((entry) => entry.parent === id)) {
      if (node.parent) child.parent = node.parent;
      else delete child.parent;
    }
  }

  for (const entry of removing) {
    const index = config.nodes.findIndex((item) => item.id === entry);
    if (index >= 0) config.nodes.splice(index, 1);
  }
  retier();

  try {
    saveConfig();
  } catch (err) {
    restoreNodes(saved);
    return send(res, 500, { error: `Could not save config: ${err.message}` });
  }

  for (const entry of removing) monitor.removeNode(entry);
  return send(res, 200, monitor.snapshot());
}

// The demo a fresh install starts on is a file setting, so the dashboard changing it writes the
// file and switches the running loop — a button that needed a restart would be half a feature.
async function setModeRoute(req, res) {
  const body = await readJson(req);
  if (!body || typeof body !== 'object') return send(res, 400, { error: 'Invalid JSON body' });
  const mode = String(body.mode || '').toLowerCase();
  if (mode !== 'demo' && mode !== 'live') return send(res, 400, { error: 'Mode must be demo or live' });
  if (ENV_MODE) {
    return send(res, 409, {
      error: `MODE=${ENV_MODE} is set for this process — change it in /etc/default/netwatch, or wherever this one is started, instead`,
    });
  }
  if (mode === monitor.mode) return send(res, 200, monitor.snapshot());

  const before = { mode: config.mode, fileMode };
  config.mode = mode;
  fileMode = mode;
  try {
    saveConfig();
  } catch (err) {
    config.mode = before.mode;
    fileMode = before.fileMode;
    return send(res, 500, { error: `Could not save config: ${err.message}` });
  }
  monitor.setMode(mode);
  return send(res, 200, monitor.snapshot());
}

// The dashboard sets webhooks but never reads their URLs back: a URL in an alerting service often
// carries a token, and the page should never hold it. So the form starts blank, a blank field
// keeps what the file says, and an empty string clears it. The same route holds quietMs, the
// repeat interval and the email block so one Save is one file write.
// An env webhook cannot be changed from the dashboard: a save would report success and deliver to
// the other URL.
function webhookLocked(res) {
  if (!ENV_WEBHOOK) return false;
  send(res, 409, { error: 'NETWATCH_WEBHOOK is set for this process — change it where it is set instead' });
  return true;
}

function heartbeatLocked(res) {
  if (!ENV_HEARTBEAT) return false;
  send(res, 409, { error: 'NETWATCH_HEARTBEAT is set for this process — change it where it is set instead' });
  return true;
}

async function setAlertsRoute(req, res) {
  const body = await readJson(req);
  if (!body || typeof body !== 'object') return send(res, 400, { error: 'Invalid JSON body' });
  // Only a request that touches the webhooks is refused while the env pins them: quietMs,
  // email and the heartbeat are independent settings and stay editable.
  if (('webhook' in body || 'webhooksOff' in body) && webhookLocked(res)) return;

  const current = config.alerts || {};
  // Always a string, so a save that only touches email does not look like a webhook being cleared.
  const webhook = ('webhook' in body ? String(body.webhook || '') : String(current.webhook || '')).trim();
  const webhooksOff = body.webhooksOff === true;
  let quietMs = current.quietMs;
  if (body.quietMs != null && body.quietMs !== '') {
    quietMs = Number(body.quietMs);
    if (!Number.isInteger(quietMs) || quietMs < 0 || quietMs > 86400000) {
      return send(res, 400, { error: 'Quiet period must be between 0 and 86400000 ms' });
    }
  }
  let repeatMs = current.repeatMs == null ? 0 : current.repeatMs;
  if ('repeatMs' in body) {
    repeatMs = body.repeatMs === '' || body.repeatMs == null ? 0 : Number(body.repeatMs);
    if (!validRepeatMs(repeatMs)) {
      return send(res, 400, { error: 'Repeat period must be 0, or between 60000 and 604800000 ms' });
    }
  }

  // The email block is stored without the password it was validated against: that one lives in
  // NETWATCH_SMTP_PASSWORD and is never written here. A null block is how the dialog removes it.
  let email = current.email;
  if ('email' in body) {
    if (body.email == null || body.email === '') {
      email = undefined;
    } else {
      const { settings, problems } = readEmailSettings(body.email, ENV_SMTP_PASSWORD);
      if (problems.length) return send(res, 400, { error: problems[0] });
      email = {
        host: settings.host,
        port: settings.port,
        tls: settings.tls,
        from: settings.from,
        to: settings.to,
        ...(settings.user ? { user: settings.user } : {}),
      };
    }
  }

  // The heartbeat URL follows the same write-only rule as a webhook URL: the page sends a new
  // one but never receives the old one. A body with no url keeps the current URL, so saving the
  // interval alone cannot silently turn the heartbeat off.
  const beforeHeartbeat = config.heartbeat;
  const currentHeartbeat =
    beforeHeartbeat && typeof beforeHeartbeat === 'object' && !Array.isArray(beforeHeartbeat) ? beforeHeartbeat : {};
  const fileHeartbeatUrl = typeof currentHeartbeat.url === 'string' ? currentHeartbeat.url.trim() : '';
  let nextHeartbeat = beforeHeartbeat;
  let heartbeatTouched = false;
  if ('heartbeat' in body) {
    heartbeatTouched = true;
    const incoming = body.heartbeat;
    if (incoming == null || incoming === '') {
      if (heartbeatLocked(res)) return;
      nextHeartbeat = undefined;
    } else if (typeof incoming !== 'object' || Array.isArray(incoming)) {
      return send(res, 400, { error: 'Heartbeat must be an object with url and everyMs, or null to turn it off' });
    } else {
      const saved = currentHeartbeat.everyMs != null ? currentHeartbeat.everyMs : DEFAULT_EVERY_MS;
      const everyMs = incoming.everyMs == null || incoming.everyMs === '' ? saved : Number(incoming.everyMs);
      if (!validEveryMs(everyMs)) {
        return send(res, 400, {
          error: `Heartbeat interval must be a whole number of milliseconds from ${MIN_EVERY_MS} to ${MAX_EVERY_MS}`,
        });
      }
      let url = fileHeartbeatUrl;
      if ('url' in incoming) {
        url = String(incoming.url == null ? '' : incoming.url).trim();
        if (url && heartbeatLocked(res)) return;
        if (url && !ENV_HEARTBEAT && !parseHeartbeatUrl(url)) {
          return send(res, 400, { error: 'Heartbeat URL must be an http or https URL' });
        }
      }
      // With no URL the heartbeat is off. Under an env URL, the interval still belongs in the
      // file so it survives a restart and a downloaded backup.
      if (ENV_HEARTBEAT) url = fileHeartbeatUrl;
      nextHeartbeat = url || ENV_HEARTBEAT ? { ...(url ? { url } : {}), everyMs } : undefined;
    }
  }

  const next = { ...current, webhook, quietMs, repeatMs };
  if (webhooksOff) {
    delete next.webhook;
    delete next.webhooks;
  }
  if (email) next.email = email;
  else delete next.email;

  // Validated before anything is written, so a rejected URL leaves the working targets alone.
  const problem = monitor.configureAlerts(next);
  if (problem) return send(res, 400, { error: problem });
  const emailProblem = monitor.configureEmail(email);
  if (emailProblem) {
    monitor.configureAlerts(current);
    return send(res, 400, { error: emailProblem });
  }
  if (heartbeatTouched) {
    const heartbeatProblem = monitor.configureHeartbeat(nextHeartbeat || null);
    if (heartbeatProblem) {
      monitor.configureAlerts(current);
      monitor.configureEmail(current.email);
      return send(res, 400, { error: heartbeatProblem });
    }
  }

  const before = config.alerts;
  config.alerts = next;
  if (heartbeatTouched) {
    if (nextHeartbeat === undefined) delete config.heartbeat;
    else config.heartbeat = nextHeartbeat;
  }
  try {
    saveConfig();
  } catch (err) {
    if (before === undefined) delete config.alerts;
    else config.alerts = before;
    if (heartbeatTouched) {
      if (beforeHeartbeat === undefined) delete config.heartbeat;
      else config.heartbeat = beforeHeartbeat;
    }
    monitor.configureAlerts(current);
    monitor.configureEmail(before && before.email);
    if (heartbeatTouched) monitor.configureHeartbeat(beforeHeartbeat || null);
    return send(res, 500, { error: `Could not save config: ${err.message}` });
  }

  const note = [];
  if (webhooksOff) note.push('Alert webhooks turned off');
  else if (webhook !== String(current.webhook || '')) note.push(webhook ? 'Alert webhook set' : 'Alert webhook cleared');
  else if (quietMs !== current.quietMs) note.push('Alert quiet period set');
  if (repeatMs !== (current.repeatMs == null ? 0 : current.repeatMs)) {
    note.push(repeatMs ? `Alerts repeat every ${Math.round(repeatMs / 60000)} min while a host is down` : 'Down alert repeats off');
  }
  // Only when it actually changed: a save of the webhook alone must not claim to have set email.
  if ('email' in body && JSON.stringify(email || null) !== JSON.stringify(current.email || null)) {
    note.push(email ? 'Email alerts set' : 'Email alerts removed');
  }
  if (heartbeatTouched) {
    if (nextHeartbeat === undefined) note.push('External heartbeat turned off');
    else if (!beforeHeartbeat) note.push('External heartbeat set');
    else {
      const beforeUrl = typeof beforeHeartbeat.url === 'string' ? beforeHeartbeat.url : '';
      const nextUrl = typeof nextHeartbeat.url === 'string' ? nextHeartbeat.url : '';
      if (beforeUrl !== nextUrl) note.push('External heartbeat URL changed');
      if ((beforeHeartbeat.everyMs ?? DEFAULT_EVERY_MS) !== nextHeartbeat.everyMs) {
        note.push(`External heartbeat every ${Math.round(nextHeartbeat.everyMs / 1000)} s`);
      }
    }
  }
  monitor.describeChange(note.join(', ') || 'Alert settings saved');
  return send(res, 200, monitor.snapshot());
}

// The Alerts dialog's two controls on the outbox: retry a stuck alert now instead of waiting
// for its next slot, or drop it so it is never sent. The entry is addressed by the id the
// snapshot gave it, and both actions are recorded in the event log.
async function queuedAlertRoute(req, res) {
  const body = await readJson(req);
  if (!body || typeof body !== 'object') return send(res, 400, { error: 'Invalid JSON body' });
  const id = String(body.id || '');
  const retry = body.action === 'retry';
  if (!retry && body.action !== 'drop') {
    return send(res, 400, { error: 'Action must be retry or drop' });
  }
  const entry = monitor.alerts.status.queue.find((item) => item.id === id);
  const changed = entry && (retry ? monitor.alerts.retry(id) : monitor.alerts.drop(id));
  if (!changed) return send(res, 404, { error: 'No queued alert has that id' });
  monitor.describeChange(
    `${retry ? 'Retried' : 'Dropped'} queued alert for ${entry.host}: ${entry.event}`,
  );
  return send(res, 200, monitor.snapshot());
}

// Writes changed webhook settings and puts the working targets back when the file cannot be
// saved, so a failed write does not leave the process delivering through settings that are not
// on disk.
function saveWebhookSettings(next) {
  const before = config.alerts;
  config.alerts = next;
  try {
    saveConfig();
    return null;
  } catch (err) {
    if (before === undefined) delete config.alerts;
    else config.alerts = before;
    monitor.configureAlerts(before || {});
    return err;
  }
}

// The second and later webhook destinations. Each has a small stable id so the outbox can say
// which targets still owe an alert; the URL never travels back to the page, so it is only ever
// written on the way in and dropped on the way out.
async function addWebhookRoute(req, res) {
  const body = await readJson(req);
  if (!body || typeof body !== 'object') return send(res, 400, { error: 'Invalid JSON body' });
  if (webhookLocked(res)) return;
  const current = config.alerts || {};
  const list = Array.isArray(current.webhooks) ? current.webhooks.slice() : [];
  const legacy = typeof current.webhook === 'string' && current.webhook.trim() ? 1 : 0;
  if (legacy + list.length >= MAX_WEBHOOKS) {
    return send(res, 400, { error: `At most ${MAX_WEBHOOKS} webhooks can be set` });
  }
  const name = String(body.name == null ? '' : body.name).trim() || 'Webhook';
  if (name.length > 40) return send(res, 400, { error: 'Webhook name must be up to 40 characters' });
  const url = String(body.url == null ? '' : body.url).trim();
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return send(res, 400, { error: 'Webhook URL must be an http or https URL' });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return send(res, 400, { error: 'Webhook URL must be an http or https URL' });
  }
  const format = webhookFormat(body.format);
  if (!format) {
    return send(res, 400, { error: `Webhook format must be one of ${WEBHOOK_FORMATS.join(', ')}` });
  }
  if ((legacy && name === 'Webhook') || list.some((entry) => entry && entry.name === name)) {
    return send(res, 400, { error: `A webhook named "${name}" is already set` });
  }

  const taken = new Set([legacy ? 'default' : null, ...list.map((entry) => entry && entry.id)].filter(Boolean));
  let id = `w-${crypto.randomBytes(2).toString('hex')}`;
  while (taken.has(id)) id = `w-${crypto.randomBytes(2).toString('hex')}`;
  // JSON is the default, so it leaves the field out and a target written before formats existed
  // stays the same shape.
  const added = { id, name, url };
  if (format !== DEFAULT_WEBHOOK_FORMAT) added.format = format;
  const next = { ...current, webhooks: [...list, added] };
  const problem = monitor.configureAlerts(next);
  if (problem) return send(res, 400, { error: problem });

  const saveError = saveWebhookSettings(next);
  if (saveError) return send(res, 500, { error: `Could not save config: ${saveError.message}` });
  monitor.describeChange(`Webhook ${name} added`);
  return send(res, 201, monitor.snapshot());
}

function removeWebhookRoute(res, id) {
  if (webhookLocked(res)) return;
  const current = config.alerts || {};
  let next;
  let name;
  if (id === 'default') {
    if (!(typeof current.webhook === 'string' && current.webhook.trim())) {
      return send(res, 404, { error: 'No webhook has that id' });
    }
    name = 'Webhook';
    next = { ...current, webhook: '' };
  } else {
    const list = Array.isArray(current.webhooks) ? current.webhooks.slice() : [];
    const index = list.findIndex((entry) => entry && entry.id === id);
    if (index < 0) return send(res, 404, { error: 'No webhook has that id' });
    name = list[index].name || 'Webhook';
    list.splice(index, 1);
    next = { ...current };
    if (list.length) next.webhooks = list;
    else delete next.webhooks;
  }
  const problem = monitor.configureAlerts(next);
  if (problem) return send(res, 400, { error: problem });
  const saveError = saveWebhookSettings(next);
  if (saveError) return send(res, 500, { error: `Could not save config: ${saveError.message}` });
  monitor.describeChange(`Webhook ${name} removed`);
  return send(res, 200, monitor.snapshot());
}

// The body format of one webhook, changed without asking for the URL again: the URL is
// write-only, so removing and re-adding a target to change its format would mean pasting the
// secret back. The legacy single webhook has no entry to carry a format, so it stays JSON.
async function editWebhookRoute(req, res, id) {
  const body = await readJson(req);
  if (!body || typeof body !== 'object') return send(res, 400, { error: 'Invalid JSON body' });
  if (webhookLocked(res)) return;
  // A format change has to name a format: an empty body must not quietly reset the target to
  // JSON.
  const format = body.format == null || body.format === '' ? null : webhookFormat(body.format);
  if (!format) {
    return send(res, 400, { error: `Webhook format must be one of ${WEBHOOK_FORMATS.join(', ')}` });
  }
  const current = config.alerts || {};
  const list = Array.isArray(current.webhooks) ? current.webhooks.slice() : [];
  const index = list.findIndex((entry) => entry && entry.id === id);
  if (index < 0) {
    if (id === 'default' && typeof current.webhook === 'string' && current.webhook.trim()) {
      return send(res, 400, {
        error: 'The single webhook always uses the json format — add it as a new webhook to choose a format',
      });
    }
    return send(res, 404, { error: 'No webhook has that id' });
  }
  const entry = list[index];
  if (webhookFormat(entry.format) === format) return send(res, 200, monitor.snapshot());

  const updated = { ...entry };
  if (format === DEFAULT_WEBHOOK_FORMAT) delete updated.format;
  else updated.format = format;
  list[index] = updated;
  const next = { ...current, webhooks: list };
  const problem = monitor.configureAlerts(next);
  if (problem) return send(res, 400, { error: problem });

  const saveError = saveWebhookSettings(next);
  if (saveError) return send(res, 500, { error: `Could not save config: ${saveError.message}` });
  monitor.describeChange(`Webhook ${entry.name || 'Webhook'} format set to ${format}`);
  return send(res, 200, monitor.snapshot());
}

// What a repeating window may not outlast: the gap to its next occurrence, in the words both the
// checks and the schedule route use. A window as long as the gap would overlap the next one.
function repeatLimit(repeat) {
  const ms = maintenancePeriod(repeat);
  if (!ms) return null;
  return { ms, text: repeat === 'daily' ? '24 hours' : '7 days' };
}

// A scheduled window silences pages while it runs. The times are stored as ISO strings so the file
// reads the same to a person and to the monitor, and a window that already ended is pruned when
// the next one is written. A repeating window repeats from its first start every day or week, and
// until stops new occurrences from starting.
function maintenanceWindowValue(body) {
  const start = typeof body.start === 'number' ? body.start : Date.parse(body.start);
  const end = typeof body.end === 'number' ? body.end : Date.parse(body.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return { error: 'Start and end must be dates and times' };
  }
  if (end <= start) return { error: 'The end must be after the start' };
  if (end - start > 30 * 86400000) return { error: 'A maintenance window can last at most 30 days' };

  const repeat = body.repeat == null || body.repeat === '' ? null : body.repeat;
  const limit = repeat ? repeatLimit(repeat) : null;
  if (repeat && !limit) return { error: 'Repeat must be daily or weekly' };
  if (limit && end - start >= limit.ms) {
    return { error: `A ${repeat} window must last less than ${limit.text}` };
  }
  let until = null;
  if (body.until != null && body.until !== '') {
    if (!repeat) return { error: 'Repeat until needs a repeat' };
    until = typeof body.until === 'number' ? body.until : Date.parse(body.until);
    if (!Number.isFinite(until)) return { error: 'Repeat until must be a date and time' };
    if (until <= start) return { error: 'Repeat until must be after the start' };
    if (until <= Date.now()) return { error: 'Repeat until must be in the future' };
  }
  if (!repeat && end <= Date.now()) return { error: 'The end must be in the future' };

  let nodes;
  if (body.nodes != null && body.nodes !== '') {
    const raw = Array.isArray(body.nodes) ? body.nodes : [body.nodes];
    const ids = [];
    for (const value of raw) {
      const id = String(value);
      if (!config.nodes.some((node) => node.id === id)) {
        return { error: `Unknown node "${id}"` };
      }
      if (!ids.includes(id)) ids.push(id);
    }
    if (ids.length) nodes = ids;
  }
  const note = String(body.note == null ? '' : body.note).trim();
  if (note.length > 80) return { error: 'Note must be up to 80 characters' };
  const window = {
    id: `mw-${crypto.randomBytes(3).toString('hex')}`,
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
  };
  if (repeat) {
    window.repeat = repeat;
    if (until != null) window.until = new Date(until).toISOString();
    // A window whose first occurrence already ended is fine only if the repeat has another one.
    const [parsed] = maintenanceOf([window]);
    if (!parsed || !maintenanceAt(parsed, Date.now())) {
      return { error: 'The repeat ends before its next window starts' };
    }
  }
  if (nodes) window.nodes = nodes;
  if (note) window.note = note;
  return { window };
}

async function addMaintenanceRoute(req, res) {
  const body = await readJson(req);
  if (!body || typeof body !== 'object') return send(res, 400, { error: 'Invalid JSON body' });
  const built = maintenanceWindowValue(body);
  if (built.error) return send(res, 400, { error: built.error });

  const now = Date.now();
  const kept = (Array.isArray(config.maintenance) ? config.maintenance : []).filter((raw) => {
    const [window] = maintenanceOf([raw]);
    return window ? maintenanceAt(window, now) !== null : false;
  });
  if (kept.length >= 50) return send(res, 400, { error: 'At most 50 maintenance windows can be kept' });
  const next = [...kept, built.window];
  const before = config.maintenance;
  config.maintenance = next;
  monitor.setMaintenance(next);
  try {
    saveConfig();
  } catch (err) {
    if (before === undefined) delete config.maintenance;
    else config.maintenance = before;
    monitor.setMaintenance(before || []);
    return send(res, 500, { error: `Could not save config: ${err.message}` });
  }
  const covers = built.window.nodes ? built.window.nodes.join(', ') : 'all hosts';
  const every = built.window.repeat
    ? `, every ${built.window.repeat === 'daily' ? 'day' : 'week'}${built.window.until ? ` until ${built.window.until}` : ''}`
    : '';
  monitor.describeChange(`Maintenance scheduled for ${covers}: ${built.window.start} to ${built.window.end}${every}`);
  return send(res, 201, monitor.snapshot());
}

function removeMaintenanceRoute(res, id) {
  const before = config.maintenance;
  const next = (Array.isArray(before) ? before : []).slice();
  const index = next.findIndex((window) => window && window.id === id);
  if (index < 0) return send(res, 404, { error: 'No maintenance window has that id' });
  const [removed] = next.splice(index, 1);
  if (next.length) config.maintenance = next;
  else delete config.maintenance;
  monitor.setMaintenance(next);
  try {
    saveConfig();
  } catch (err) {
    config.maintenance = before;
    monitor.setMaintenance(before || []);
    return send(res, 500, { error: `Could not save config: ${err.message}` });
  }
  monitor.describeChange(`Maintenance window cancelled${removed.note ? `: ${removed.note}` : ''}`);
  return send(res, 200, monitor.snapshot());
}

// The config as a file to keep, with the webhook and heartbeat URLs left out: they can carry
// tokens, and the download is meant to be copied around as a backup. The file it writes can be
// uploaded again; an upload with no URL keeps the one in use, so a round trip does not turn the
// heartbeat off. The file itself is written by the browser, not this server, so it stays a
// manual backup rather than a second copy of the secrets.
function downloadConfigRoute(res) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    raw = { ...config, mode: fileMode };
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.alerts && typeof raw.alerts === 'object') {
    const alerts = { ...raw.alerts };
    delete alerts.webhook;
    delete alerts.webhooks;
    if (Object.keys(alerts).length) raw.alerts = alerts;
    else delete raw.alerts;
  }
  if (
    raw &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    raw.heartbeat &&
    typeof raw.heartbeat === 'object' &&
    !Array.isArray(raw.heartbeat)
  ) {
    const heartbeat = { ...raw.heartbeat };
    delete heartbeat.url;
    if (Object.keys(heartbeat).length) raw.heartbeat = heartbeat;
    else delete raw.heartbeat;
  }
  const body = `${JSON.stringify(raw, null, 2)}\n`;
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-disposition': 'attachment; filename="network.json"',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

// An uploaded config goes through the same checks --check runs and the same adoption a restore
// uses. The file it replaces is kept in the history first, so an import is undone the same way a
// dashboard save is. A file with neither webhook field keeps the webhooks in use, because the
// download leaves their URLs out; a file that sets either field, even to empty, replaces them.
// The heartbeat URL follows the same rule: missing from the upload means keep the current one,
// while `heartbeat: null`, an empty url or another URL replaces it.
async function importConfigRoute(req, res) {
  const body = await readJson(req, MAX_IMPORT_BODY);
  if (
    !body ||
    typeof body !== 'object' ||
    !body.config ||
    typeof body.config !== 'object' ||
    Array.isArray(body.config)
  ) {
    return send(res, 400, { error: 'Send the imported file as {"config": {...}}' });
  }

  const incoming = body.config;
  const problems = configProblems(incoming);
  if (problems.length) return send(res, 422, { problems });

  const alerts = incoming.alerts || {};
  const setsWebhooks = 'webhook' in alerts || 'webhooks' in alerts;
  const kept = setsWebhooks ? {} : webhooksIn(config.alerts);
  const keptWebhooks = !setsWebhooks && Object.keys(kept).length > 0;
  if (keptWebhooks) incoming.alerts = { ...alerts, ...kept };

  // A downloaded file has the heartbeat URL stripped but keeps its interval. A file that names
  // no URL therefore keeps the URL in use; an explicit null or empty url turns it off.
  const currentHeartbeat =
    config.heartbeat && typeof config.heartbeat === 'object' && !Array.isArray(config.heartbeat)
      ? config.heartbeat
      : {};
  const currentHeartbeatUrl =
    typeof currentHeartbeat.url === 'string' ? currentHeartbeat.url.trim() : '';
  const incomingHeartbeat = incoming.heartbeat;
  // configProblems already let this through as null, undefined or a plain object.
  const heartbeatNamesUrl =
    incomingHeartbeat === null || (incomingHeartbeat && 'url' in incomingHeartbeat);
  const keptHeartbeat = Boolean(currentHeartbeatUrl) && !heartbeatNamesUrl;
  if (keptHeartbeat) {
    const everyMs =
      incomingHeartbeat && incomingHeartbeat.everyMs != null
        ? incomingHeartbeat.everyMs
        : currentHeartbeat.everyMs;
    incoming.heartbeat = {
      ...(incomingHeartbeat || {}),
      url: currentHeartbeatUrl,
      ...(everyMs != null ? { everyMs } : {}),
    };
  }
  if (keptWebhooks || keptHeartbeat) {
    const after = configProblems(incoming);
    if (after.length) return send(res, 422, { problems: after });
  }

  const text = `${JSON.stringify(incoming, null, 2)}\n`;
  archiveConfig();
  try {
    writeConfigFile(text);
  } catch (err) {
    return send(res, 500, { error: `Could not write config: ${err.message}` });
  }
  const keptNotes = [];
  if (keptWebhooks) keptNotes.push('current webhooks kept');
  if (keptHeartbeat) keptNotes.push('current heartbeat kept');
  monitor.describeChange(
    `Imported ${CONFIG_PATH} from an uploaded file${keptNotes.length ? ` (${keptNotes.join(', ')})` : ''}`,
  );
  const report = reloadConfig();
  if (!report.ok) return send(res, 422, report);
  return send(res, 200, {
    ...report,
    keptWebhooks,
    keptHeartbeat,
    versions: listHistory(),
    state: monitor.snapshot(),
  });
}

function history(res, url) {
  const wanted = url.searchParams.get('host');
  const snapshot = monitor.snapshot();
  const nodes = wanted
    ? snapshot.nodes.filter((node) => node.id === wanted || node.name === wanted)
    : snapshot.nodes;
  if (!nodes.length) return send(res, 404, { error: `No host matches ${wanted}` });

  return send(res, 200, {
    now: snapshot.now,
    hosts: nodes.map((node) => ({
      id: node.id,
      name: node.name,
      status: node.status,
      uptime: node.uptime,
      uptime24: node.uptime24,
      uptime7: node.uptime7,
      uptime30: node.uptime30,
      slowMs: monitor.slowMsOf(node.id),
      mutedUntil: node.mutedUntil,
      buckets: node.buckets,
      hourly: monitor.hourlyHistory(node.id),
      history: node.history,
    })),
  });
}

function stream(req, res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  res.write(stateFrame());
  hub.add(res);
  req.on('close', () => hub.remove(res));
}

function bearerToken(req) {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

function secureEqual(given, expected) {
  if (!given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function tokenMatches(given) {
  return secureEqual(given, TOKEN);
}

function readTokenMatches(given) {
  return secureEqual(given, READ_TOKEN);
}

function cookieValue(req) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === READ_COOKIE) return rest.join('=');
  }
  return '';
}

// The cookie carries an HMAC of the token, not the token itself, so it cannot be read out of the
// browser or replayed as a bearer header. With no token set every read is open, as it was before.
// Either token's cookie proves a read; no cookie can prove a change, which still needs the full
// token in the Authorization header itself.
function cookieMatches(req) {
  if (!AUTH_REQUIRED) return true;
  const given = cookieValue(req);
  return secureEqual(given, AUTH_VALUE) || secureEqual(given, READ_AUTH_VALUE);
}

// A change needs the full token in the Authorization header itself — a cookie or the read token is
// not enough — and has to look like the dashboard talking to itself: a JSON content-type (a form
// on another site cannot send one without a preflight) and an Origin that matches this host.
function mutationProblem(req) {
  if (TOKEN && !tokenMatches(bearerToken(req))) {
    return { status: 401, error: TOKEN_MESSAGE };
  }
  if (!TOKEN && READ_TOKEN) {
    return { status: 401, error: READ_ONLY_MESSAGE };
  }

  const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') {
    return { status: 415, error: 'Mutations require content-type: application/json' };
  }

  // Behind a reverse proxy the Host header is often the proxy's own address — nginx's
  // proxy_pass does that by default — so an Origin that matches what the browser typed would
  // look foreign and the dashboard would refuse its own buttons. Sec-Fetch-Site is the
  // browser's own label and a script cannot set it, so it is the answer that survives a proxy;
  // Origin against Host or X-Forwarded-Host is the fallback for a client that sends neither.
  const site = (req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site) {
    if (site === 'same-origin' || site === 'none') return null;
    return { status: 403, error: 'Cross-origin changes are not allowed' };
  }

  const origin = req.headers.origin;
  if (origin) {
    let originHost = '';
    try {
      originHost = new URL(origin).host;
    } catch {
      // A malformed Origin is not one of ours.
    }
    const forwarded = (req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const hosts = [req.headers.host, forwarded].filter(Boolean);
    if (!hosts.includes(originHost)) {
      return { status: 403, error: 'Cross-origin changes are not allowed' };
    }
  }

  return null;
}

function serveStatic(pathname, res, method) {
  const relative = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.resolve(PUBLIC_DIR, `.${path.posix.normalize(relative)}`);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return send(res, 403, 'Forbidden', 'text/plain; charset=utf-8');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
    res.end(method === 'HEAD' ? undefined : data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      return send(res, 400, { error: 'Bad request' });
    }

    // GET and HEAD only read; anything under /api/ that changes state has to clear the guard.
    // A cookie is enough to read but not to change: a change must still carry the full token in
    // the Authorization header, so a page on another site cannot use the session this browser
    // already has, and a host with only a read token refuses every change.
    const readMethod = req.method === 'GET' || req.method === 'HEAD';
    if (url.pathname.startsWith('/api/') && !readMethod) {
      const problem = mutationProblem(req);
      if (problem) return send(res, problem.status, { error: problem.error });
    }

    // With either token set, everything that serves monitor data needs a token: the API, the
    // event stream and /metrics. The dashboard files stay open because the page that asks for the
    // token has to load first. A read can prove it with the Authorization header or the HttpOnly
    // cookie the server sets once a header has been accepted, which is what lets EventSource and
    // reloads in the same tab work without putting the token in a URL.
    const guarded = url.pathname.startsWith('/api/') || url.pathname === '/metrics';
    const bearerGiven = bearerToken(req);
    const bearerFull = tokenMatches(bearerGiven);
    const bearerOk = bearerFull || readTokenMatches(bearerGiven);
    const cookieOk = cookieMatches(req);
    if (guarded && AUTH_REQUIRED && !bearerOk && !cookieOk) {
      return send(res, 401, { error: READ_MESSAGE, requiresToken: true });
    }
    if (bearerOk && !cookieOk) {
      // Secure only when the request actually arrived over TLS (directly or through a proxy that
      // said so): setting it on plain HTTP would make the browser drop the cookie.
      const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
      const secure = Boolean(req.socket.encrypted) || forwarded === 'https';
      res.setHeader(
        'set-cookie',
        `${READ_COOKIE}=${bearerFull ? AUTH_VALUE : READ_AUTH_VALUE}; Path=/; HttpOnly; SameSite=Strict${
          secure ? '; Secure' : ''
        }`,
      );
    }

    // The version rides along with the state so a host can say which build it is on: re-running
    // install.sh is the upgrade path, and this is how you tell what it left behind.
    if (url.pathname === '/api/state') {
      return send(res, 200, {
        version: VERSION,
        requiresToken: AUTH_REQUIRED,
        openToLan: OPEN_TO_LAN,
        ...monitor.snapshot(),
      });
    }
    // One host's recent history, or every host's: what the dashboard already receives, without
    // the diagram, for a script that wants the numbers rather than a picture.
    if (url.pathname === '/api/history') return history(res, url);
    // What the Walk button in a host's editor asks for, instead of a shell.
    if (url.pathname === '/api/snmp/walk' && req.method === 'POST') return await walkRoute(req, res);
    if (url.pathname === '/api/alerts/test' && req.method === 'POST') {
      if (!monitor.alerts.enabled) {
        return send(res, 400, {
          error: 'Alerts are off — set alerts.webhook or alerts.email in network.json, or NETWATCH_WEBHOOK',
        });
      }
      const result = await monitor.alerts.test();
      return send(res, result.ok ? 200 : 502, result);
    }
    // The same reload SIGHUP runs, so a hand edit is adopted without a shell — the report
    // says what was taken or why it was not.
    if (url.pathname === '/api/reload' && req.method === 'POST') {
      const report = reloadConfig();
      return send(res, report.ok ? 200 : 422, report);
    }
    // The versions a save replaced, newest first, and the way back to one of them.
    if (url.pathname === '/api/config/history') return send(res, 200, { versions: listHistory() });
    if (url.pathname === '/api/config/restore' && req.method === 'POST') {
      return await restoreConfigRoute(req, res);
    }
    // A copy of the config to keep, and a config to bring back in.
    if (url.pathname === '/api/config/download') return downloadConfigRoute(res);
    if (url.pathname === '/api/config/import' && req.method === 'POST') {
      return await importConfigRoute(req, res);
    }
    if (url.pathname === '/api/stream') return stream(req, res);
    if (url.pathname === '/api/mode' && req.method === 'POST') return await setModeRoute(req, res);
    if (url.pathname === '/api/alerts' && req.method === 'POST') return await setAlertsRoute(req, res);
    if (url.pathname === '/api/alerts/queue' && req.method === 'POST') {
      return await queuedAlertRoute(req, res);
    }
    if (url.pathname === '/api/webhooks' && req.method === 'POST') return await addWebhookRoute(req, res);
    if (url.pathname === '/api/maintenance' && req.method === 'POST') {
      return await addMaintenanceRoute(req, res);
    }
    if (url.pathname === '/api/hosts' && req.method === 'POST') return await addHost(req, res);
    if (url.pathname === '/api/nodes' && req.method === 'POST') return await addNode(req, res);

    const webhookMatch = url.pathname.match(/^\/api\/webhooks\/([A-Za-z0-9_-]{1,32})$/);
    if (webhookMatch && (req.method === 'PATCH' || req.method === 'PUT')) {
      return await editWebhookRoute(req, res, webhookMatch[1]);
    }
    if (webhookMatch && req.method === 'DELETE') return removeWebhookRoute(res, webhookMatch[1]);

    const maintenanceMatch = url.pathname.match(/^\/api\/maintenance\/([A-Za-z0-9_-]{1,32})$/);
    if (maintenanceMatch && req.method === 'DELETE') {
      return removeMaintenanceRoute(res, maintenanceMatch[1]);
    }

    const nodeMatch = url.pathname.match(/^\/api\/nodes\/([A-Za-z0-9_-]{1,64})$/);
    if (nodeMatch && (req.method === 'PATCH' || req.method === 'PUT')) {
      return await editNode(req, res, nodeMatch[1]);
    }
    if (nodeMatch && req.method === 'DELETE') {
      return removeNodeRoute(res, nodeMatch[1], url.searchParams.get('mode'));
    }

    // The walk lists a device's objects; this makes one of them part of the check.
    const oidMatch = url.pathname.match(/^\/api\/nodes\/([A-Za-z0-9_-]{1,64})\/oids$/);
    if (oidMatch && req.method === 'POST') return await addOidRoute(req, res, oidMatch[1]);

    // One of those readings, named by the label it is read as: PUT moves it to another OID, and
    // DELETE takes it out. The label is encoded, so a space or a slash in one still reaches here.
    const labelMatch = url.pathname.match(/^\/api\/nodes\/([A-Za-z0-9_-]{1,64})\/oids\/(.+)$/);
    if (labelMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
      let label;
      try {
        label = decodeURIComponent(labelMatch[2]);
      } catch {
        return send(res, 400, { error: 'Invalid label' });
      }
      return await changeOidRoute(req, res, labelMatch[1], label);
    }

    const muteMatch = url.pathname.match(/^\/api\/hosts\/([A-Za-z0-9_-]{1,64})\/mute$/);
    if (muteMatch && req.method === 'POST') {
      const minutes = muteMinutes(await readJson(req));
      if (minutes == null) return send(res, 400, { error: 'Minutes must be between 0 and 1440' });
      if (!monitor.muteNode(muteMatch[1], minutes)) return send(res, 404, { error: 'Host not found' });
      return send(res, 200, monitor.snapshot());
    }

    if (url.pathname === '/api/mute' && req.method === 'POST') {
      const minutes = muteMinutes(await readJson(req));
      if (minutes == null) return send(res, 400, { error: 'Minutes must be between 0 and 1440' });
      monitor.muteAll(minutes);
      return send(res, 200, monitor.snapshot());
    }

    // A liveness probe that reveals nothing but the version: Docker, install.sh and CI wait on
    // this instead of /api/state, which a token now locks. With no token set it is no more open
    // than the dashboard already is.
    if (url.pathname === '/healthz') {
      return send(res, 200, { ok: true, version: VERSION, requiresToken: AUTH_REQUIRED });
    }

    // Prometheus scrapes a plain path, and it only reads what /api/state already serves.
    if (url.pathname === '/metrics') {
      return send(res, 200, metricsText(), 'text/plain; version=0.0.4; charset=utf-8');
    }

    if (url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(res, 405, { error: 'Method not allowed' });
    }
    return serveStatic(url.pathname, res, req.method);
  } catch (err) {
    console.error(err);
    return send(res, 500, { error: 'Internal error' });
  }
});

const heartbeat = setInterval(() => {
  hub.ping(': ping\n\n');
}, 15000);
heartbeat.unref();

server.listen(PORT, HOST, () => {
  console.log(`netwatch listening on http://${HOST}:${PORT}`);
  console.log(`config: ${CONFIG_PATH} (${config.mode || 'demo'} mode)`);
  console.log(`journal: ${JOURNAL_PATH}`);

  // A monitor that hands the whole diagram to anyone who can reach the port should say so once,
  // in the place the operator is already looking.
  if (OPEN_TO_LAN) {
    console.warn(
      `netwatch: ${HOST}:${PORT} needs no token, so every host name, address and status is readable by anything that can reach it — set NETWATCH_TOKEN or NETWATCH_READ_TOKEN before this port is exposed beyond the LAN`,
    );
  }
});

// A hand-edited network.json takes effect on SIGHUP: the checks above decide whether it is
// adopted, and one that fails them is reported while the config in use stays. The monitor holds
// the node objects its runtimes point at, so surviving nodes are edited where they are rather
// than replaced — new objects would leave it watching the old names, parents and checks.
function reloadConfig() {
  let next;
  try {
    next = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    console.error(`netwatch: SIGHUP: could not read ${CONFIG_PATH}: ${err.message}`);
    console.error('netwatch: SIGHUP: keeping the config in use');
    return { ok: false, problems: [`${CONFIG_PATH}: ${err.message}`] };
  }

  const problems = configProblems(next);
  if (problems.length) {
    for (const problem of problems) console.error(`netwatch: config: ${problem}`);
    console.error(`netwatch: SIGHUP: ${CONFIG_PATH} not loaded; keeping the config in use`);
    return { ok: false, problems };
  }

  // The file's mode is what a later dashboard edit writes back, so it follows the file here even
  // before the switch below runs.
  fileMode = next.mode;

  const wanted = new Map(next.nodes.map((node) => [node.id, node]));
  const added = [];
  const removed = [];
  const changed = [];

  for (const node of config.nodes.slice()) {
    if (wanted.has(node.id)) continue;
    config.nodes.splice(config.nodes.indexOf(node), 1);
    monitor.removeNode(node.id);
    removed.push(node.name);
  }

  for (const [id, node] of wanted) {
    const existing = config.nodes.find((entry) => entry.id === id);
    if (!existing) {
      config.nodes.push(node);
      monitor.addNode(node);
      added.push(node.name);
      continue;
    }

    const before = JSON.stringify(existing);
    const beforeCheck = JSON.stringify(existing.check || null);
    // A key the file dropped is gone, not left behind from the copy in memory.
    for (const key of Object.keys(existing)) {
      if (!(key in node)) delete existing[key];
    }
    Object.assign(existing, node);
    if (JSON.stringify(existing) === before) continue;
    changed.push(existing.name);

    if (beforeCheck !== JSON.stringify(existing.check || null)) {
      if (existing.check) {
        monitor.updateNode(id, existing.check);
      } else {
        // A host that lost its check is a node on the diagram now, not a thing being watched.
        monitor.removeNode(id);
        monitor.addNode(existing);
      }
    }
  }

  // The snapshot reads the title from config every time, so it takes effect as it is.
  if ('title' in next) config.title = next.title;
  else delete config.title;

  // Mode and the alert settings are adopted too, so a hand edit and a dashboard button are the
  // same kind of change: nothing in the file waits for a restart that the UI's own button would
  // not need. An env override still outranks the file and is never written back over it.
  if (next.mode && next.mode !== monitor.mode) {
    if (ENV_MODE) {
      console.error(
        `netwatch: SIGHUP: MODE=${ENV_MODE} pins this process to ${monitor.mode} mode — unset it and restart to use ${next.mode}`,
      );
    } else {
      monitor.setMode(next.mode);
      changed.push(`mode → ${next.mode}`);
    }
  }
  // Email goes first: it is its own block, and adopting it before the webhook keeps the
  // wholesale comparison below from swallowing a change the monitor has not been told about.
  const nextEmail = (next.alerts || {}).email;
  if (JSON.stringify(nextEmail || null) !== JSON.stringify((config.alerts || {}).email || null)) {
    const problem = monitor.configureEmail(nextEmail);
    if (problem) {
      console.error(`netwatch: SIGHUP: alerts.email not adopted — ${problem}`);
    } else {
      config.alerts = { ...(config.alerts || {}) };
      if (nextEmail) config.alerts.email = nextEmail;
      else delete config.alerts.email;
      changed.push('email alerts');
    }
  }

  if (!ENV_WEBHOOK && JSON.stringify(next.alerts || null) !== JSON.stringify(config.alerts || null)) {
    const problem = monitor.configureAlerts(next.alerts || {});
    if (problem) {
      console.error(`netwatch: SIGHUP: alerts not adopted — ${problem}`);
    } else {
      config.alerts = next.alerts || {};
      changed.push('alert settings');
    }
  }
  // The external heartbeat is adopted on its own too, so a hand edit takes effect without a
  // restart. An env NETWATCH_HEARTBEAT still supplies the URL; the interval follows the file.
  const nextHeartbeat = next.heartbeat;
  if (JSON.stringify(nextHeartbeat ?? null) !== JSON.stringify(config.heartbeat ?? null)) {
    const problem = monitor.configureHeartbeat(nextHeartbeat ?? null);
    if (problem) {
      console.error(`netwatch: SIGHUP: heartbeat not adopted — ${problem}`);
    } else {
      if (nextHeartbeat == null) delete config.heartbeat;
      else config.heartbeat = nextHeartbeat;
      changed.push('heartbeat');
    }
  }
  // Maintenance windows are adopted even while an env webhook pins another setting: they are
  // independent of where the pages go.
  const nextMaintenance = Array.isArray(next.maintenance) ? next.maintenance : [];
  if (JSON.stringify(nextMaintenance) !== JSON.stringify(Array.isArray(config.maintenance) ? config.maintenance : [])) {
    monitor.setMaintenance(nextMaintenance);
    if (nextMaintenance.length) config.maintenance = nextMaintenance;
    else delete config.maintenance;
    changed.push('maintenance windows');
  }

  // The loop's timings are numbers it can adopt last, once the mode decides the interval.
  monitor.reconfigure(next);

  const moved = [];
  if (added.length) moved.push(`added ${added.join(', ')}`);
  if (removed.length) moved.push(`removed ${removed.join(', ')}`);
  if (changed.length) moved.push(`changed ${changed.join(', ')}`);
  const summary = moved.length ? moved.join(', ') : 'no changes';
  console.log(`netwatch: SIGHUP: reloaded ${CONFIG_PATH} — ${summary}`);

  monitor.describeChange(`Reloaded ${CONFIG_PATH}: ${summary}`);
  scheduleBroadcast();
  return { ok: true, added, removed, changed };
}

process.on('SIGHUP', reloadConfig);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    journal.flush();
    process.exit(0);
  });
}
