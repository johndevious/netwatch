'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Monitor } = require('./lib/monitor');
const { Journal } = require('./lib/journal');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const CONFIG_PATH = path.resolve(process.env.CONFIG || path.join(ROOT, 'network.json'));
const JOURNAL_PATH = path.resolve(
  process.env.JOURNAL || path.join(path.dirname(CONFIG_PATH), 'netwatch.journal.json'),
);
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const MAX_BODY = 16384;
const HOST_PATTERN = /^[A-Za-z0-9._:%-]{1,253}$/;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

let config;
try {
  config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
} catch (err) {
  console.error(`Could not read config at ${CONFIG_PATH}: ${err.message}`);
  process.exit(1);
}
const fileMode = config.mode;
if (process.env.MODE) config.mode = process.env.MODE;
config.nodes = Array.isArray(config.nodes) ? config.nodes : [];

const journal = new Journal(JOURNAL_PATH);
const monitor = new Monitor(config, journal);
const clients = new Set();
let broadcastTimer = null;
let lastBroadcast = 0;

function broadcast() {
  lastBroadcast = Date.now();
  if (clients.size === 0) return;
  const payload = `data: ${JSON.stringify(monitor.snapshot())}\n\n`;
  for (const client of clients) {
    try {
      client.write(payload);
    } catch {
      clients.delete(client);
    }
  }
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

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return null;
  }
}

// Keeps an env MODE override out of the file it was never written to.
function saveConfig() {
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify({ ...config, mode: fileMode }, null, 2)}\n`);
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

  if (type === 'ping') {
    if (!HOST_PATTERN.test(address)) return { error: 'Ping needs a hostname or IP address' };
    return { check: { type: 'ping', host: address, slowMs: slowMs || 120 } };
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
    return { check: { type: 'http', url: url.toString(), slowMs: slowMs || 150 } };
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

  const node = {
    id: slugId(name, ids),
    name,
    kind: 'server',
    tier: 3,
    parent: parent || defaultParent(config.nodes),
    detail: '',
    check: built.check,
  };

  config.nodes.push(node);
  try {
    saveConfig();
  } catch (err) {
    config.nodes.pop();
    return send(res, 500, { error: `Could not save config: ${err.message}` });
  }

  monitor.addMonitoredNode(node);
  return send(res, 201, monitor.snapshot());
}

async function editHost(req, res, id) {
  const body = await readJson(req);
  if (!body || typeof body !== 'object') return send(res, 400, { error: 'Invalid JSON body' });

  const node = config.nodes.find((entry) => entry.id === id);
  if (!node) return send(res, 404, { error: 'Host not found' });
  if (!node.check) return send(res, 400, { error: 'Only monitored hosts can be edited here' });

  // Keep settings the editor does not touch, so changing a port cannot reset them.
  const built = buildCheck({
    ...body,
    community: body.community || node.check.community,
    version: body.version || node.check.version,
  });
  if (built.error) return send(res, 400, { error: built.error });

  const previous = node.check;
  node.check = built.check;
  try {
    saveConfig();
  } catch (err) {
    node.check = previous;
    return send(res, 500, { error: `Could not save config: ${err.message}` });
  }

  monitor.updateNode(id, built.check);
  return send(res, 200, monitor.snapshot());
}

function removeHost(res, id) {
  const index = config.nodes.findIndex((node) => node.id === id);
  if (index < 0) return send(res, 404, { error: 'Host not found' });
  if (!config.nodes[index].check) {
    return send(res, 400, { error: 'Only monitored hosts can be removed here' });
  }

  const [node] = config.nodes.splice(index, 1);
  const children = config.nodes.filter((other) => other.parent === id);
  for (const other of children) other.parent = node.parent || undefined;

  try {
    saveConfig();
  } catch (err) {
    config.nodes.splice(index, 0, node);
    for (const other of children) other.parent = id;
    return send(res, 500, { error: `Could not save config: ${err.message}` });
  }

  monitor.removeNode(id);
  return send(res, 200, monitor.snapshot());
}

function stream(req, res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  res.write(`data: ${JSON.stringify(monitor.snapshot())}\n\n`);
  clients.add(res);
  req.on('close', () => clients.delete(res));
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

    if (url.pathname === '/api/state') return send(res, 200, monitor.snapshot());
    if (url.pathname === '/api/alerts/test' && req.method === 'POST') {
      if (!monitor.alerts.enabled) {
        return send(res, 400, { error: 'Alerts are off — set alerts.webhook in network.json' });
      }
      const result = await monitor.alerts.test();
      return send(res, result.ok ? 200 : 502, result);
    }
    if (url.pathname === '/api/stream') return stream(req, res);
    if (url.pathname === '/api/hosts' && req.method === 'POST') return await addHost(req, res);

    const hostMatch = url.pathname.match(/^\/api\/hosts\/([A-Za-z0-9_-]{1,64})$/);
    if (hostMatch && req.method === 'DELETE') return removeHost(res, hostMatch[1]);
    if (hostMatch && (req.method === 'PATCH' || req.method === 'PUT')) {
      return await editHost(req, res, hostMatch[1]);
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
  for (const client of clients) client.write(': ping\n\n');
}, 15000);
heartbeat.unref();

server.listen(PORT, HOST, () => {
  console.log(`netwatch listening on http://${HOST}:${PORT}`);
  console.log(`config: ${CONFIG_PATH} (${config.mode || 'demo'} mode)`);
  console.log(`journal: ${JOURNAL_PATH}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    journal.flush();
    process.exit(0);
  });
}
