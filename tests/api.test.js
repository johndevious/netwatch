'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { beforeEach, afterEach, describe, test } = require('node:test');
const { smtpServer } = require('./fake-smtp');
const { ber, unsignedBytes, fakeAgent, nextInTable, closeAgents } = require('./fake-snmp');
const { MIN_EVERY_MS, MAX_EVERY_MS } = require('../lib/heartbeat');

const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'server.js');
const REAL_CONFIG = path.join(ROOT, 'network.json');

// A different process still owns the demo server and could rewrite network.json, so the
// suite takes its own hash and proves at the end that nothing here touched the file.
const realConfigHash = () =>
  crypto.createHash('sha256').update(fs.readFileSync(REAL_CONFIG)).digest('hex');
const REAL_CONFIG_HASH = realConfigHash();

function baseNodes() {
  return [
    { id: 'wan', name: 'wan', kind: 'cloud', tier: 0 },
    { id: 'fw', name: 'fw', kind: 'firewall', tier: 1, parent: 'wan' },
    { id: 'sw', name: 'sw', kind: 'switch', tier: 2, parent: 'fw' },
    { id: 'nas-01', name: 'nas-01', kind: 'server', tier: 3, parent: 'sw', check: { type: 'ping', host: '127.0.0.1' } },
    { id: 'db-01', name: 'db-01', kind: 'server', tier: 3, parent: 'sw', check: { type: 'tcp', host: '127.0.0.1', port: 5432 } },
  ];
}

// The email block a test points at a fake relay. No user: a sign-in without a password is
// refused on purpose, and these tests are about the transport, not about auth.
function emailBlock(port) {
  return {
    host: '127.0.0.1',
    port,
    tls: 'none',
    from: 'netwatch@lab.test',
    to: ['ops@lab.test'],
  };
}

// A local heartbeat receiver for the live server process: it records each GET and answers with
// the status the test picks.
function heartbeatReceiver(respond = () => 200) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    res.writeHead(respond(requests.length));
    res.end('ok');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/ping`,
        requests,
        async close() {
          server.closeAllConnections?.();
          await new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitForReady(base, log) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/state`);
      // A token-guarded server answers 401 until a token is given: it is up either way.
      if (res.ok || res.status === 401) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`server did not start:\n${log()}`);
}

// Every test gets its own config and journal in a temp directory; network.json is never
// read by the server under test and never written.
async function startServer(nodes = baseNodes(), env = {}, settings = {}, seed = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netwatch-test-'));
  const configPath = path.join(dir, 'network.json');
  const journalPath = path.join(dir, 'journal.json');
  fs.writeFileSync(
    configPath,
    `${JSON.stringify({ title: 'Scratch', mode: 'demo', pollMs: 250, timeoutMs: 100, ...settings, nodes }, null, 2)}\n`,
  );
  if (seed.journal) fs.writeFileSync(journalPath, `${JSON.stringify(seed.journal)}\n`);

  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    cwd: dir,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      CONFIG: configPath,
      JOURNAL: journalPath,
      MODE: 'demo',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let log = '';
  child.stdout.on('data', (chunk) => {
    log += chunk;
  });
  child.stderr.on('data', (chunk) => {
    log += chunk;
  });

  const base = `http://127.0.0.1:${port}`;
  try {
    await waitForReady(base, () => log);
  } catch (err) {
    child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }

  return {
    base,
    dir,
    child,
    log: () => log,
    configPath,
    journalPath,
    readConfig: () => JSON.parse(fs.readFileSync(configPath, 'utf8')),
    readConfigText: () => fs.readFileSync(configPath, 'utf8'),
    async stop() {
      if (child.exitCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill('SIGTERM');
        await exited;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function api(server, method, pathname, body, extra = {}) {
  const headers = method === 'GET' ? extra : { 'content-type': 'application/json', ...extra };
  const res = await fetch(`${server.base}${pathname}`, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, body: json, text };
}

// --check, --probe and --snmp-walk all read a file and exit, so they share one synchronous spawn.
function runCli(nodes, flag, settings = {}, env = {}, args = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netwatch-cli-'));
  const configPath = path.join(dir, 'network.json');
  fs.writeFileSync(
    configPath,
    `${JSON.stringify({ title: 'Scratch', mode: 'demo', ...settings, nodes }, null, 2)}\n`,
  );
  try {
    return spawnSync(process.execPath, [SERVER, flag, ...args], {
      env: { ...process.env, CONFIG: configPath, ...env },
      encoding: 'utf8',
      // A CLI that lingers would block this process for good; cap it so it fails instead.
      timeout: 15000,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// A refusal must be the documented status *and* message, so a 400 cannot pass with the
// wrong reason attached to it.
function refused(res, status, message) {
  assert.equal(res.status, status, `expected ${status}, got ${res.status}: ${res.text}`);
  assert.equal(res.body.error, message);
}

async function waitFor(predicate, log) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`condition did not hold:\n${log()}`);
}

const find = (snapshot, id) => snapshot.nodes.find((node) => node.id === id);
const fileNode = (server, id) => server.readConfig().nodes.find((node) => node.id === id);

describe('node API', () => {
  let server;
  beforeEach(async () => {
    server = await startServer();
  });
  afterEach(async () => {
    await server.stop();
  });

  test('reports the version it is running, so a host can say which build it is on', async () => {
    const res = await api(server, 'GET', '/api/state');
    assert.equal(res.status, 200);
    assert.equal(res.body.version, require('../package.json').version);
  });

  test('--version answers without a config file, for packaging and dead hosts', () => {
    const res = spawnSync(process.execPath, [SERVER, '--version'], {
      cwd: os.tmpdir(),
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), require('../package.json').version);
  });

  test('reports alert delivery health and how long since a check finished', async () => {
    const res = await api(server, 'GET', '/api/state');

    assert.equal(res.status, 200);
    assert.equal(res.body.alerts.enabled, false, 'demo mode delivers nothing');
    assert.equal(res.body.alerts.failures, 0);
    assert.equal(res.body.alerts.lastError, null);
    assert.ok('lastCheckAt' in res.body, 'state carries when a check last finished');
    assert.equal(res.body.requiresToken, false);
  });

  test('keeps the mode network.json already had when a change rewrites it', async () => {
    // The write goes through a temp file and a rename, which would otherwise hand the config the
    // process umask — quietly undoing an operator's chmod on the first dashboard edit.
    fs.chmodSync(server.configPath, 0o600);

    const res = await api(server, 'POST', '/api/hosts', {
      name: 'cache-09',
      address: '127.0.0.1',
      type: 'ping',
    });

    assert.equal(res.status, 201, res.text);
    assert.equal(fs.statSync(server.configPath).mode & 0o777, 0o600);
  });

  test('switches between demo and live from the dashboard, writing the mode to the file', async () => {
    // Every test server starts with MODE=demo, which the file cannot beat: say so rather than
    // accepting a switch that the next restart would undo.
    const pinned = await api(server, 'POST', '/api/mode', { mode: 'live' });
    assert.equal(pinned.status, 409);
    assert.match(pinned.body.error, /MODE=demo is set/);

    await server.stop();
    server = await startServer(baseNodes(), { MODE: '' });

    const refused = await api(server, 'POST', '/api/mode', { mode: 'prod' });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /demo or live/);

    const started = await api(server, 'GET', '/api/state');
    assert.equal(started.body.mode, 'demo');
    assert.ok(started.body.nodes.some((node) => node.monitored), 'the demo config has hosts to switch');

    const live = await api(server, 'POST', '/api/mode', { mode: 'live' });
    assert.equal(live.status, 200, live.text);
    assert.equal(live.body.mode, 'live');
    assert.equal(server.readConfig().mode, 'live');
    // A demo run invents its numbers, so they go instead of becoming a claim about real hosts.
    assert.ok(
      live.body.nodes.filter((node) => node.monitored).every((node) => node.status === 'unknown'),
      'the simulated statuses are dropped on the way to live checks',
    );

    const back = await api(server, 'POST', '/api/mode', { mode: 'demo' });
    assert.equal(back.status, 200, back.text);
    assert.equal(back.body.mode, 'demo');
    assert.equal(server.readConfig().mode, 'demo');

    // The same switch by hand, which is what the reload path has to adopt too.
    fs.writeFileSync(server.configPath, `${JSON.stringify({ ...server.readConfig(), mode: 'live' }, null, 2)}\n`);
    const reloaded = await api(server, 'POST', '/api/reload');
    assert.equal(reloaded.status, 200, reloaded.text);
    assert.ok(reloaded.body.changed.includes('mode → live'), reloaded.text);
    assert.equal((await api(server, 'GET', '/api/state')).body.mode, 'live');
  });

  test('sets the alert webhook from the dashboard without ever handing it back', async () => {
    // Switching to live is how a stored webhook is shown to start delivering, and MODE=demo
    // would refuse that switch.
    await server.stop();
    server = await startServer(baseNodes(), { MODE: '' });

    const url = 'http://127.0.0.1:9/netwatch-secret-hook';
    const saved = await api(server, 'POST', '/api/alerts', { webhook: url, quietMs: 5000 });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.body.alerts.configured, true);
    assert.equal(saved.body.alerts.quietMs, 5000);
    assert.equal(server.readConfig().alerts.webhook, url);
    assert.equal(server.readConfig().alerts.quietMs, 5000);
    assert.equal(saved.body.alerts.enabled, false, 'demo mode stores the URL and delivers nothing');

    const state = await api(server, 'GET', '/api/state');
    assert.equal(
      JSON.stringify(state.body).includes('netwatch-secret-hook'),
      false,
      'the webhook can carry a token, so reads never carry it back',
    );

    // The same URL starts delivering once the checks are real, without a restart.
    const live = await api(server, 'POST', '/api/mode', { mode: 'live' });
    assert.equal(live.body.alerts.enabled, true);
    await api(server, 'POST', '/api/mode', { mode: 'demo' });

    // A save that leaves the field out keeps it, and a URL it cannot use leaves it alone rather
    // than switching alerting off as a side effect.
    const kept = await api(server, 'POST', '/api/alerts', { quietMs: 1000 });
    assert.equal(kept.status, 200, kept.text);
    assert.equal(server.readConfig().alerts.webhook, url);

    const refused = await api(server, 'POST', '/api/alerts', { webhook: 'ftp://127.0.0.1/hook' });
    assert.equal(refused.status, 400);
    assert.equal(server.readConfig().alerts.webhook, url);

    const cleared = await api(server, 'POST', '/api/alerts', { webhook: '' });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal(cleared.body.alerts.configured, false);
    assert.equal(server.readConfig().alerts.webhook, '');

    const badQuiet = await api(server, 'POST', '/api/alerts', { quietMs: -1 });
    assert.equal(badQuiet.status, 400);
  });

  test('lists the alert queue and retries or drops one queued alert by id', async () => {
    await server.stop();
    const at = Date.now();
    const queued = {
      id: 'q-seed0001',
      payload: {
        event: 'down',
        id: 'nas-01',
        host: 'nas-01',
        message: 'nas-01 is not responding',
        at: new Date(at - 60000).toISOString(),
      },
      channels: { webhooks: ['default'], email: false },
      attempts: 2,
      firstAt: at - 60000,
      nextAt: at + 120000,
    };
    server = await startServer(
      baseNodes(),
      {},
      { alerts: { webhook: 'http://127.0.0.1:9/hook' } },
      { journal: { version: 1, alerts: { quiet: [], outbox: [queued] }, nodes: {} } },
    );

    const state = await api(server, 'GET', '/api/state');
    assert.equal(state.body.alerts.queued, 1);
    assert.equal(state.body.alerts.queue.length, 1);
    const [entry] = state.body.alerts.queue;
    assert.equal(entry.id, 'q-seed0001');
    assert.equal(entry.host, 'nas-01');
    assert.equal(entry.event, 'down');
    assert.equal(entry.firstAt, queued.firstAt);
    assert.equal(entry.nextAt, queued.nextAt);
    assert.deepEqual(entry.channels, { webhooks: ['default'], email: false });

    // Retry makes the entry due at once and records the action in the event log.
    const retried = await api(server, 'POST', '/api/alerts/queue', { id: entry.id, action: 'retry' });
    assert.equal(retried.status, 200, retried.text);
    assert.ok(retried.body.alerts.queue[0].nextAt <= Date.now());
    assert.ok(
      retried.body.events.some((event) => event.message === 'Retried queued alert for nas-01: down'),
    );
    const savedRetry = JSON.parse(fs.readFileSync(server.journalPath, 'utf8'));
    assert.ok(savedRetry.alerts.outbox[0].nextAt <= Date.now(), 'the retry reached the journal');

    refused(
      await api(server, 'POST', '/api/alerts/queue', { id: entry.id, action: 'shrug' }),
      400,
      'Action must be retry or drop',
    );
    refused(
      await api(server, 'POST', '/api/alerts/queue', { id: 'q-ghost', action: 'retry' }),
      404,
      'No queued alert has that id',
    );

    const dropped = await api(server, 'POST', '/api/alerts/queue', { id: entry.id, action: 'drop' });
    assert.equal(dropped.status, 200, dropped.text);
    assert.equal(dropped.body.alerts.queued, 0);
    assert.deepEqual(dropped.body.alerts.queue, []);
    assert.equal(dropped.body.alerts.dropped, 0, 'a deliberate drop is not an expired alert');
    assert.ok(
      dropped.body.events.some((event) => event.message === 'Dropped queued alert for nas-01: down'),
    );
    const savedDrop = JSON.parse(fs.readFileSync(server.journalPath, 'utf8'));
    assert.equal(savedDrop.alerts.outbox.length, 0, 'the drop reached the journal');
  });

  test('gives an infrastructure node a check, and takes it away again', async () => {
    const added = await api(server, 'POST', '/api/nodes', { name: 'core-sw2', kind: 'switch', detail: 'lab' });
    assert.equal(added.status, 201, added.text);
    const id = added.body.nodes.find((node) => node.name === 'core-sw2').id;
    assert.equal(find(added.body, id).monitored, false);

    const checked = await api(server, 'PATCH', `/api/nodes/${id}`, { type: 'ping', address: '127.0.0.1' });
    assert.equal(checked.status, 200, checked.text);
    assert.equal(find(checked.body, id).monitored, true);
    assert.equal(find(checked.body, id).check.type, 'ping');
    assert.equal(find(checked.body, id).kind, 'switch', 'watching a switch does not make it a host');
    assert.deepEqual(server.readConfig().nodes.find((node) => node.id === id).check, {
      type: 'ping',
      host: '127.0.0.1',
      slowMs: 120,
    });

    // An empty type is the editor's "no check": the node keeps its place and stops being watched.
    const cleared = await api(server, 'PATCH', `/api/nodes/${id}`, { type: '' });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal(find(cleared.body, id).monitored, false);
    assert.equal(find(cleared.body, id).check, null);
    assert.equal('check' in server.readConfig().nodes.find((node) => node.id === id), false);
  });

  test('SIGHUP adopts a hand-edited config, and a bad file changes nothing', async () => {
    const ids = async () => (await api(server, 'GET', '/api/state')).body.nodes.map((node) => node.id);
    assert.deepEqual(await ids(), ['wan', 'fw', 'sw', 'nas-01', 'db-01']);

    // Edited the way an operator would: one host renamed, one gone, one added, a knob moved.
    const edited = server.readConfig();
    edited.pollMs = 2000;
    edited.nodes = edited.nodes.filter((node) => node.id !== 'db-01');
    const renas = edited.nodes.find((node) => node.id === 'nas-01');
    renas.name = 'nas-01 renamed';
    renas.check.host = '10.1.2.3';
    edited.nodes.push({
      id: 'cam-01',
      name: 'cam-01',
      parent: 'sw',
      check: { type: 'tcp', host: '127.0.0.1', port: 8080 },
    });
    fs.writeFileSync(server.configPath, `${JSON.stringify(edited, null, 2)}\n`);

    const reloads = () => (server.log().match(/SIGHUP: reloaded/g) || []).length;
    server.child.kill('SIGHUP');
    await waitFor(
      async () => (await ids()).includes('cam-01') && reloads() === 1,
      () => server.log(),
    );

    assert.deepEqual(await ids(), ['wan', 'fw', 'sw', 'nas-01', 'cam-01']);
    const state = (await api(server, 'GET', '/api/state')).body;
    assert.equal(find(state, 'nas-01').name, 'nas-01 renamed');
    assert.equal(
      find(state, 'cam-01').monitored,
      true,
      'a host added by hand is watched like one added from the dashboard',
    );
    assert.equal(find(state, 'nas-01').address, '10.1.2.3');
    assert.ok(
      state.events.some((event) => event.message === 'Now checking nas-01 renamed at 10.1.2.3'),
      'a host re-pointed by hand is re-checked, not left on its old target',
    );
    assert.ok(
      state.events.some((event) => /Now polling every 2000 ms/.test(event.message)),
      'a new poll interval is adopted by the running loop, not only named',
    );

    // A reload adopts the mode too, and the mode it adopts has to survive the next dashboard
    // edit — otherwise that save quietly restores the mode the file was just edited away from.
    const live = { ...server.readConfig(), mode: 'live' };
    fs.writeFileSync(server.configPath, `${JSON.stringify(live, null, 2)}\n`);
    server.child.kill('SIGHUP');
    await waitFor(() => reloads() === 2, () => server.log());

    const added = await api(server, 'POST', '/api/hosts', {
      name: 'cam-02',
      address: '127.0.0.1',
      type: 'ping',
    });
    assert.equal(added.status, 201, added.text);
    assert.equal(server.readConfig().mode, 'live', 'a dashboard edit keeps the mode the file was edited to');
    assert.equal(
      (await api(server, 'GET', '/api/state')).body.mode,
      'demo',
      'MODE=demo pins the running process, so the file cannot switch it',
    );
    assert.match(server.log(), /MODE=demo pins this process/, 'and the pin is said out loud');

    // Kept while the file still holds the good config: the bad write below replaces it.
    const kept = server.readConfig();

    // A file that fails the same checks --check runs leaves the running config in place.
    fs.writeFileSync(
      server.configPath,
      JSON.stringify({ nodes: [{ id: 'bad', name: 'bad', check: { type: 'tcp', host: '127.0.0.1', port: 70000 } }] }),
    );
    server.child.kill('SIGHUP');
    await waitFor(() => server.log().includes('not loaded'), () => server.log());

    assert.deepEqual(await ids(), ['wan', 'fw', 'sw', 'nas-01', 'cam-01', 'cam-02']);
    assert.match(server.log(), /port between 1 and 65535/, 'the reason is said out loud');
    assert.equal(server.child.exitCode, null, 'a rejected reload must not take the service down');

    // And the handler is still there for the fix that follows.
    const fixed = { ...kept, nodes: kept.nodes.filter((node) => node.id !== 'cam-01') };
    fs.writeFileSync(server.configPath, `${JSON.stringify(fixed, null, 2)}\n`);
    server.child.kill('SIGHUP');
    await waitFor(async () => !(await ids()).includes('cam-01'), () => server.log());
    assert.deepEqual(await ids(), ['wan', 'fw', 'sw', 'nas-01', 'cam-02']);
  });

  test('reloads a hand-edited config from the dashboard, and refuses a bad one', async () => {
    const edited = server.readConfig();
    edited.nodes.push({
      id: 'ui-01',
      name: 'ui-01',
      parent: 'sw',
      check: { type: 'tcp', host: '127.0.0.1', port: 8080 },
    });
    fs.writeFileSync(server.configPath, `${JSON.stringify(edited, null, 2)}\n`);

    const res = await api(server, 'POST', '/api/reload');
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body, { ok: true, added: ['ui-01'], removed: [], changed: [] });
    const adopted = await api(server, 'GET', '/api/state');
    assert.ok(adopted.body.nodes.some((node) => node.id === 'ui-01'));

    fs.writeFileSync(server.configPath, JSON.stringify({ nodes: [{ id: 'bad' }] }));
    const refused = await api(server, 'POST', '/api/reload');
    assert.equal(refused.status, 422);
    assert.equal(refused.body.ok, false);
    assert.match(refused.body.problems.join(' '), /needs a name/);
    const kept = await api(server, 'GET', '/api/state');
    assert.ok(
      kept.body.nodes.some((node) => node.id === 'ui-01'),
      'a refused reload leaves the running config in place',
    );
  });

  test('an edit that lands while a reload is adopting does not lose either', async () => {
    const edited = server.readConfig();
    edited.nodes.push({
      id: 'hand-01',
      name: 'hand-01',
      parent: 'sw',
      check: { type: 'tcp', host: '127.0.0.1', port: 8080 },
    });
    fs.writeFileSync(server.configPath, `${JSON.stringify(edited, null, 2)}\n`);

    const { port } = new URL(server.base);
    const body = JSON.stringify({ name: 'typed-01', address: '127.0.0.1', type: 'ping' });
    const socket = net.connect(Number(port), '127.0.0.1');
    await new Promise((resolve) => socket.once('connect', resolve));
    let response = '';
    socket.on('data', (chunk) => {
      response += chunk;
    });
    const closed = new Promise((resolve) => socket.once('close', resolve));

    socket.write(
      `POST /api/hosts HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n`,
    );
    socket.write(body.slice(0, 10));
    await new Promise((resolve) => setTimeout(resolve, 100));

    server.child.kill('SIGHUP');
    await waitFor(() => (server.log().match(/SIGHUP: reloaded/g) || []).length === 1, () => server.log());

    socket.write(body.slice(10));
    await closed;

    assert.match(response, /HTTP\/1\.1 201/, 'the edit that arrived during the reload succeeded');
    const answer = JSON.parse(response.slice(response.indexOf('\r\n\r\n') + 4));
    assert.ok(
      answer.nodes.some((node) => node.id === 'hand-01'),
      'the edit was applied to the topology the reload had just installed',
    );
    const state = (await api(server, 'GET', '/api/state')).body;
    const ids = state.nodes.map((node) => node.id);
    assert.ok(ids.includes('hand-01'), 'the reload was applied');
    assert.ok(ids.includes('typed-01'), 'and the edit landed on top of it');
    const file = server.readConfig();
    assert.ok(file.nodes.some((node) => node.id === 'hand-01'));
    assert.ok(file.nodes.some((node) => node.id === 'typed-01'), 'both reached the file');
  });

  test('serves history per host, and 404s for one it does not have', async () => {
    const one = await api(server, 'GET', '/api/history?host=nas-01');
    assert.equal(one.status, 200);
    assert.equal(one.body.hosts.length, 1);
    assert.equal(one.body.hosts[0].id, 'nas-01');
    assert.ok(Array.isArray(one.body.hosts[0].history));
    assert.ok('uptime7' in one.body.hosts[0], 'the weekly figure travels with the day');
    assert.ok('uptime30' in one.body.hosts[0], 'the 30-day figure travels with it');
    assert.ok('slowMs' in one.body.hosts[0], 'the history carries the slow threshold');
    assert.ok(Array.isArray(one.body.hosts[0].hourly), 'the stored hourly buckets are listed');

    const byName = await api(server, 'GET', '/api/history?host=db-01');
    assert.equal(byName.status, 200, 'a name is enough to find the host');

    const all = await api(server, 'GET', '/api/history');
    assert.equal(all.status, 200);
    assert.ok(all.body.hosts.length >= 5);

    refused(await api(server, 'GET', '/api/history?host=ghost'), 404, 'No host matches ghost');
  });

  test('a token locks reads and changes, and a bearer sets a read cookie', async () => {
    const guarded = await startServer(baseNodes(), { NETWATCH_TOKEN: 'swordfish' });
    const message = 'This host needs a token: send Authorization: Bearer <NETWATCH_TOKEN>';
    try {
      // Reads are locked too: state, history, metrics and the event stream all refuse a caller
      // with no proof, while the dashboard files stay open so the token prompt can load.
      refused(await api(guarded, 'GET', '/api/state'), 401, message);
      refused(await api(guarded, 'GET', '/api/history'), 401, message);
      assert.equal((await fetch(`${guarded.base}/`)).status, 200, 'the page itself still loads');
      const health = await fetch(`${guarded.base}/healthz`);
      assert.equal(health.status, 200, 'the liveness probe needs no token');
      assert.equal((await health.json()).version, require('../package.json').version);

      const raw = await fetch(`${guarded.base}/api/state`, {
        headers: { authorization: 'Bearer swordfish' },
      });
      assert.equal(raw.status, 200);
      const cookie = raw.headers.get('set-cookie') || '';
      assert.match(cookie, /^netwatch_auth=[0-9a-f]{64};/);
      assert.match(cookie, /HttpOnly/);
      assert.match(cookie, /SameSite=Strict/);
      assert.doesNotMatch(cookie, /swordfish/, 'the cookie is derived from the token, not the token');
      const jar = cookie.split(';')[0];
      const state = await api(guarded, 'GET', '/api/state', undefined, { cookie: jar });
      assert.equal(state.status, 200);
      assert.equal(state.body.requiresToken, true);

      assert.equal((await fetch(`${guarded.base}/metrics`)).status, 401);
      const metrics = await fetch(`${guarded.base}/metrics`, {
        headers: { authorization: 'Bearer swordfish' },
      });
      assert.equal(metrics.status, 200);
      assert.match(await metrics.text(), /netwatch_up/);

      const noStream = await fetch(`${guarded.base}/api/stream`);
      assert.equal(noStream.status, 401);
      await noStream.text();
      const stream = await fetch(`${guarded.base}/api/stream`, { headers: { cookie: jar } });
      assert.equal(stream.status, 200, 'the cookie is what lets EventSource connect');
      assert.match(stream.headers.get('content-type'), /text\/event-stream/);
      await stream.body.cancel();

      // Changes need the header even when the cookie is present, so a page elsewhere cannot ride
      // the session the browser already has.
      refused(await api(guarded, 'POST', '/api/mute', { minutes: 5 }), 401, message);
      refused(
        await api(guarded, 'POST', '/api/mute', { minutes: 5 }, { authorization: 'Bearer wrong' }),
        401,
        message,
      );
      refused(await api(guarded, 'POST', '/api/mute', { minutes: 5 }, { cookie: jar }), 401, message);

      const ok = await api(guarded, 'POST', '/api/mute', { minutes: 5 }, { authorization: 'Bearer swordfish' });
      assert.ok(ok.status < 300, ok.text);
    } finally {
      await guarded.stop();
    }
  });

  test('a read-only token reads and cannot change, and alone it locks changes', async () => {
    const only = await startServer(baseNodes(), { NETWATCH_READ_TOKEN: 'peek' });
    try {
      const message = 'This host needs a token: send Authorization: Bearer <NETWATCH_READ_TOKEN>';
      refused(await api(only, 'GET', '/api/state'), 401, message);
      const noMetrics = await fetch(`${only.base}/metrics`);
      assert.equal(noMetrics.status, 401);
      assert.equal((await noMetrics.json()).error, message);

      const raw = await fetch(`${only.base}/api/state`, { headers: { authorization: 'Bearer peek' } });
      assert.equal(raw.status, 200);
      const cookie = raw.headers.get('set-cookie') || '';
      assert.match(cookie, /^netwatch_auth=[0-9a-f]{64};/);
      assert.doesNotMatch(cookie, /peek/, 'the cookie is derived from the token, not the token');
      const jar = cookie.split(';')[0];
      const state = await api(only, 'GET', '/api/state', undefined, { cookie: jar });
      assert.equal(state.body.requiresToken, true);
      const metrics = await fetch(`${only.base}/metrics`, { headers: { authorization: 'Bearer peek' } });
      assert.equal(metrics.status, 200);
      assert.match(await metrics.text(), /netwatch_up/);
      const stream = await fetch(`${only.base}/api/stream`, { headers: { cookie: jar } });
      assert.equal(stream.status, 200, 'the read cookie is what lets EventSource connect');
      await stream.body.cancel();

      // With only the read token set, no one can change anything: that is what read-only means.
      // Every change says so, whether it carries the read token, the cookie or nothing.
      const closed = 'This host is read-only: set NETWATCH_TOKEN to allow changes';
      refused(await api(only, 'POST', '/api/mute', { minutes: 5 }, { authorization: 'Bearer peek' }), 401, closed);
      refused(await api(only, 'POST', '/api/mute', { minutes: 5 }, { cookie: jar }), 401, closed);
      refused(await api(only, 'POST', '/api/mute', { minutes: 5 }), 401, closed);
    } finally {
      await only.stop();
    }

    const both = await startServer(baseNodes(), { NETWATCH_TOKEN: 'full', NETWATCH_READ_TOKEN: 'peek' });
    try {
      const message = 'This host needs a token: send Authorization: Bearer <NETWATCH_TOKEN>';
      refused(
        await api(both, 'GET', '/api/state'),
        401,
        'This host needs a token: send Authorization: Bearer <NETWATCH_TOKEN> or <NETWATCH_READ_TOKEN>',
      );
      const read = await api(both, 'GET', '/api/state', undefined, { authorization: 'Bearer peek' });
      assert.equal(read.status, 200, 'the read token opens reads');
      refused(await api(both, 'POST', '/api/mute', { minutes: 5 }, { authorization: 'Bearer peek' }), 401, message);
      const raw = await fetch(`${both.base}/api/state`, { headers: { authorization: 'Bearer peek' } });
      const jar = (raw.headers.get('set-cookie') || '').split(';')[0];
      assert.equal((await api(both, 'GET', '/api/state', undefined, { cookie: jar })).status, 200);
      refused(await api(both, 'POST', '/api/mute', { minutes: 5 }, { cookie: jar }), 401, message);
      const ok = await api(both, 'POST', '/api/mute', { minutes: 5 }, { authorization: 'Bearer full' });
      assert.ok(ok.status < 300, ok.text);
    } finally {
      await both.stop();
    }
  });

  test('validates and stores the repeat interval', async () => {
    refused(
      await api(server, 'POST', '/api/alerts', { repeatMs: 1000 }),
      400,
      'Repeat period must be 0, or between 60000 and 604800000 ms',
    );
    const saved = await api(server, 'POST', '/api/alerts', { repeatMs: 300000 });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.body.alerts.repeatMs, 300000);
    assert.equal(server.readConfig().alerts.repeatMs, 300000);
    const off = await api(server, 'POST', '/api/alerts', { repeatMs: 0 });
    assert.equal(off.status, 200, off.text);
    assert.equal(server.readConfig().alerts.repeatMs, 0);
  });

  test('adds and removes a second webhook without handing URLs back', async () => {
    const first = 'http://127.0.0.1:9/one-secret';
    const second = 'http://127.0.0.1:9/two-secret';
    const legacy = await api(server, 'POST', '/api/alerts', { webhook: first });
    assert.equal(legacy.status, 200, legacy.text);
    const added = await api(server, 'POST', '/api/webhooks', { name: 'Backup chat', url: second });
    assert.equal(added.status, 201, added.text);
    assert.equal(added.body.alerts.webhooks.length, 2);
    assert.deepEqual(added.body.alerts.webhooks.map((entry) => entry.name).sort(), ['Backup chat', 'Webhook']);
    assert.equal(JSON.stringify(added.body).includes('two-secret'), false, 'URLs never come back');
    const saved = server.readConfig();
    assert.equal(saved.alerts.webhook, first);
    assert.equal(saved.alerts.webhooks.length, 1);
    assert.equal(saved.alerts.webhooks[0].name, 'Backup chat');
    assert.equal(saved.alerts.webhooks[0].url, second);

    refused(
      await api(server, 'POST', '/api/webhooks', { name: 'Bad', url: 'ftp://127.0.0.1/x' }),
      400,
      'Webhook URL must be an http or https URL',
    );
    refused(
      await api(server, 'POST', '/api/webhooks', { name: 'Backup chat', url: 'http://127.0.0.1:9/three' }),
      400,
      'A webhook named "Backup chat" is already set',
    );

    const id = added.body.alerts.webhooks.find((entry) => entry.name === 'Backup chat').id;
    const removed = await api(server, 'DELETE', `/api/webhooks/${id}`);
    assert.equal(removed.status, 200, removed.text);
    assert.equal(removed.body.alerts.webhooks.length, 1);
    assert.equal(server.readConfig().alerts.webhooks, undefined);
    refused(await api(server, 'DELETE', `/api/webhooks/${id}`), 404, 'No webhook has that id');

    // Turn off clears the legacy field and the list together.
    await api(server, 'POST', '/api/webhooks', { name: 'Backup chat', url: second });
    const off = await api(server, 'POST', '/api/alerts', { webhooksOff: true });
    assert.equal(off.status, 200, off.text);
    assert.equal(off.body.alerts.configured, false);
    assert.equal(server.readConfig().alerts.webhooks, undefined);
    assert.equal(server.readConfig().alerts.webhook || '', '');
  });

  test('sets a webhook format, edits it without the URL, and validates it', async () => {
    const added = await api(server, 'POST', '/api/webhooks', {
      name: 'Ops chat',
      url: 'http://127.0.0.1:9/chat-secret',
      format: 'slack',
    });
    assert.equal(added.status, 201, added.text);
    assert.equal(added.body.alerts.webhooks[0].format, 'slack');
    assert.equal(JSON.stringify(added.body).includes('chat-secret'), false, 'URLs never come back');
    assert.equal(server.readConfig().alerts.webhooks[0].format, 'slack');

    refused(
      await api(server, 'POST', '/api/webhooks', {
        name: 'Bad',
        url: 'http://127.0.0.1:9/bad',
        format: 'teams',
      }),
      400,
      'Webhook format must be one of json, slack, discord, ntfy, gotify',
    );

    const id = added.body.alerts.webhooks[0].id;
    const changed = await api(server, 'PATCH', `/api/webhooks/${id}`, { format: 'ntfy' });
    assert.equal(changed.status, 200, changed.text);
    assert.equal(changed.body.alerts.webhooks[0].format, 'ntfy');
    assert.equal(server.readConfig().alerts.webhooks[0].format, 'ntfy');
    assert.equal(server.readConfig().alerts.webhooks[0].url, 'http://127.0.0.1:9/chat-secret');
    assert.ok(changed.body.events.some((event) => event.message.includes('format set to ntfy')));

    refused(
      await api(server, 'PATCH', `/api/webhooks/${id}`, { format: 'teams' }),
      400,
      'Webhook format must be one of json, slack, discord, ntfy, gotify',
    );
    refused(
      await api(server, 'PATCH', `/api/webhooks/${id}`, {}),
      400,
      'Webhook format must be one of json, slack, discord, ntfy, gotify',
    );
    refused(
      await api(server, 'PATCH', '/api/webhooks/ghost', { format: 'slack' }),
      404,
      'No webhook has that id',
    );

    // JSON is the default, so choosing it takes the field back out of the file.
    const back = await api(server, 'PATCH', `/api/webhooks/${id}`, { format: 'json' });
    assert.equal(back.status, 200, back.text);
    assert.equal(back.body.alerts.webhooks[0].format, 'json');
    assert.equal('format' in server.readConfig().alerts.webhooks[0], false);

    // The legacy single webhook has no entry to carry a format, so it always sends JSON.
    await api(server, 'POST', '/api/alerts', { webhook: 'http://127.0.0.1:9/hook' });
    refused(
      await api(server, 'PATCH', '/api/webhooks/default', { format: 'slack' }),
      400,
      'The single webhook always uses the json format — add it as a new webhook to choose a format',
    );
    const state = await api(server, 'GET', '/api/state');
    assert.deepEqual(
      state.body.alerts.webhooks.map((entry) => [entry.name, entry.format]),
      [
        ['Webhook', 'json'],
        ['Ops chat', 'json'],
      ],
    );
  });

  test('NETWATCH_WEBHOOK_FORMAT sets the env webhook format and stays locked', async () => {
    const live = await startServer(baseNodes(), {
      NETWATCH_WEBHOOK: 'http://127.0.0.1:9/env-secret',
      NETWATCH_WEBHOOK_FORMAT: 'slack',
    });
    try {
      const state = await api(live, 'GET', '/api/state');
      assert.equal(state.body.alerts.webhooksLocked, true);
      assert.equal(state.body.alerts.webhooks.length, 1);
      assert.equal(state.body.alerts.webhooks[0].id, 'env');
      assert.equal(state.body.alerts.webhooks[0].format, 'slack');
      assert.equal(JSON.stringify(state.body).includes('env-secret'), false);
      refused(
        await api(live, 'POST', '/api/webhooks', {
          name: 'x',
          url: 'http://127.0.0.1:9/other',
          format: 'discord',
        }),
        409,
        'NETWATCH_WEBHOOK is set for this process — change it where it is set instead',
      );
    } finally {
      await live.stop();
    }

    // An unknown env format is named instead of quietly sending a body the target cannot read.
    const bad = await startServer(baseNodes(), {
      NETWATCH_WEBHOOK: 'http://127.0.0.1:9/env-secret',
      NETWATCH_WEBHOOK_FORMAT: 'teams',
    });
    try {
      const state = await api(bad, 'GET', '/api/state');
      assert.equal(state.body.alerts.configured, false);
      assert.match(bad.log(), /alerts disabled — Webhook format must be one of/);
    } finally {
      await bad.stop();
    }
  });

  test('--check validates webhook formats', () => {
    const nodes = [{ id: 'a', name: 'a', kind: 'server', tier: 3 }];
    const bad = runCli(nodes, '--check', {
      alerts: {
        webhooks: [{ id: 'ops', name: 'Ops', url: 'https://example.invalid/hook', format: 'teams' }],
      },
    });
    assert.equal(bad.status, 1);
    assert.match(
      bad.stderr,
      /alerts\.webhooks\[0\]\.format must be one of json, slack, discord, ntfy, gotify/,
    );
    const good = runCli(nodes, '--check', {
      alerts: {
        webhooks: ['json', 'slack', 'discord', 'ntfy', 'gotify'].map((format, index) => ({
          id: `w${index}`,
          name: format,
          url: 'https://example.invalid/hook',
          format,
        })),
      },
    });
    assert.equal(good.status, 0, good.stderr);
  });

  test('schedules, lists and cancels maintenance windows', async () => {
    const now = Date.now();
    const start = new Date(now + 60000).toISOString();
    const end = new Date(now + 3600000).toISOString();
    const added = await api(server, 'POST', '/api/maintenance', {
      start,
      end,
      nodes: ['nas-01'],
      note: 'Firmware',
    });
    assert.equal(added.status, 201, added.text);
    assert.equal(added.body.maintenance.length, 1);
    const window = added.body.maintenance[0];
    assert.equal(window.note, 'Firmware');
    assert.deepEqual(window.nodes, ['nas-01']);
    assert.equal(window.active, false);
    assert.equal(server.readConfig().maintenance[0].start, start);

    refused(
      await api(server, 'POST', '/api/maintenance', { start: end, end: start }),
      400,
      'The end must be after the start',
    );
    refused(
      await api(server, 'POST', '/api/maintenance', { start, end, nodes: ['ghost'] }),
      400,
      'Unknown node "ghost"',
    );
    refused(
      await api(server, 'POST', '/api/maintenance', { start: 'soon', end }),
      400,
      'Start and end must be dates and times',
    );

    // An already-active window is allowed, and the snapshot marks it.
    const active = await api(server, 'POST', '/api/maintenance', {
      start: new Date(now - 60000).toISOString(),
      end,
      note: 'Now',
    });
    assert.equal(active.status, 201, active.text);
    const live = active.body.maintenance.find((entry) => entry.note === 'Now');
    assert.equal(live.active, true);
    assert.equal(live.nodes, null, 'no nodes means every host');

    const removed = await api(server, 'DELETE', `/api/maintenance/${window.id}`);
    assert.equal(removed.status, 200, removed.text);
    assert.equal(removed.body.maintenance.some((entry) => entry.id === window.id), false);
    refused(
      await api(server, 'DELETE', `/api/maintenance/${window.id}`),
      404,
      'No maintenance window has that id',
    );
  });

  test('schedules and lists a repeating maintenance window', async () => {
    const now = Date.now();
    const start = new Date(now + 60000).toISOString();
    const end = new Date(now + 2 * 3600000).toISOString();
    const until = new Date(now + 20 * 86400000).toISOString();
    const added = await api(server, 'POST', '/api/maintenance', {
      start,
      end,
      repeat: 'weekly',
      until,
      note: 'Patch night',
    });
    assert.equal(added.status, 201, added.text);
    const window = added.body.maintenance.find((entry) => entry.note === 'Patch night');
    assert.equal(window.repeat, 'weekly');
    assert.equal(window.until, Date.parse(until));
    assert.equal(window.active, false);
    assert.equal(window.start, Date.parse(start));
    assert.equal(server.readConfig().maintenance[0].repeat, 'weekly');
    assert.equal(server.readConfig().maintenance[0].until, until);

    refused(
      await api(server, 'POST', '/api/maintenance', { start, end, repeat: 'monthly' }),
      400,
      'Repeat must be daily or weekly',
    );
    refused(
      await api(server, 'POST', '/api/maintenance', {
        start,
        end: new Date(Date.parse(start) + 24 * 3600000).toISOString(),
        repeat: 'daily',
      }),
      400,
      'A daily window must last less than 24 hours',
    );
    refused(
      await api(server, 'POST', '/api/maintenance', { start, end, until }),
      400,
      'Repeat until needs a repeat',
    );
    refused(
      await api(server, 'POST', '/api/maintenance', { start, end, repeat: 'daily', until: start }),
      400,
      'Repeat until must be after the start',
    );
    refused(
      await api(server, 'POST', '/api/maintenance', {
        start: new Date(now - 2 * 3600000).toISOString(),
        end: new Date(now - 3600000).toISOString(),
        repeat: 'daily',
        until: new Date(now - 60000).toISOString(),
      }),
      400,
      'Repeat until must be in the future',
    );

    // A repeating window whose first occurrence already ended still has a next one, so it is
    // accepted and kept when the next schedule prunes the list.
    const earlier = await api(server, 'POST', '/api/maintenance', {
      start: new Date(now - 2 * 3600000).toISOString(),
      end: new Date(now - 3600000).toISOString(),
      repeat: 'daily',
      note: 'Already ran today',
    });
    assert.equal(earlier.status, 201, earlier.text);
    const repeated = earlier.body.maintenance.find((entry) => entry.note === 'Already ran today');
    assert.equal(repeated.active, false);
    assert.equal(repeated.start, now - 2 * 3600000 + 86400000);
    assert.ok(
      earlier.body.maintenance.some((entry) => entry.id === window.id),
      'the repeating window survives pruning',
    );

    // Cancelling removes the whole series.
    const removed = await api(server, 'DELETE', `/api/maintenance/${window.id}`);
    assert.equal(removed.status, 200, removed.text);
    assert.equal(removed.body.maintenance.some((entry) => entry.id === window.id), false);
  });

  test('downloads the config without webhook or heartbeat URLs and imports a checked file, keeping URLs it left out', async () => {
    await api(server, 'POST', '/api/alerts', {
      webhook: 'http://127.0.0.1:9/hook-secret',
      quietMs: 5000,
      repeatMs: 300000,
      heartbeat: { url: 'http://127.0.0.1:9/beat-secret', everyMs: 120000 },
    });
    await api(server, 'POST', '/api/webhooks', {
      name: 'Chat',
      url: 'http://127.0.0.1:9/chat-secret',
      format: 'ntfy',
    });

    const res = await fetch(`${server.base}/api/config/download`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition') || '', /attachment; filename="network.json"/);
    const text = await res.text();
    assert.equal(text.includes('hook-secret'), false, 'webhook URLs stay out of a downloaded copy');
    assert.equal(text.includes('chat-secret'), false);
    assert.equal(text.includes('beat-secret'), false, 'the heartbeat URL stays out too');
    assert.equal(JSON.parse(text).alerts.quietMs, 5000);
    assert.equal(JSON.parse(text).alerts.repeatMs, 300000);
    assert.equal(JSON.parse(text).heartbeat.everyMs, 120000);
    assert.equal('url' in JSON.parse(text).heartbeat, false);

    // A file that fails the checks replaces nothing.
    const before = server.readConfigText();
    const bad = await api(server, 'POST', '/api/config/import', { config: { nodes: [{ id: 'x' }] } });
    assert.equal(bad.status, 422, bad.text);
    assert.ok(Array.isArray(bad.body.problems) && bad.body.problems.length);
    assert.equal(server.readConfigText(), before);

    // A valid file is adopted live and the file it replaced is kept in the history. Its alerts
    // block comes from the download, so it has no webhook fields and keeps the webhooks in use.
    const next = {
      title: 'Imported',
      mode: 'demo',
      nodes: [
        { id: 'wan', name: 'wan', kind: 'cloud' },
        { id: 'nas-01', name: 'nas-01', kind: 'server', parent: 'wan', check: { type: 'ping', host: '127.0.0.1' } },
      ],
      alerts: JSON.parse(text).alerts,
      heartbeat: JSON.parse(text).heartbeat,
    };
    const imported = await api(server, 'POST', '/api/config/import', { config: next });
    assert.equal(imported.status, 200, imported.text);
    assert.equal(imported.body.keptWebhooks, true);
    assert.equal(imported.body.keptHeartbeat, true);
    assert.equal(imported.body.state.title, 'Imported');
    assert.deepEqual(imported.body.state.nodes.map((node) => node.id).sort(), ['nas-01', 'wan']);
    assert.ok(imported.body.versions.length >= 1, 'the replaced file is kept');
    assert.equal(server.readConfig().title, 'Imported');
    assert.equal(server.readConfig().alerts.webhook, 'http://127.0.0.1:9/hook-secret');
    assert.deepEqual(
      server.readConfig().alerts.webhooks.map((entry) => entry.url),
      ['http://127.0.0.1:9/chat-secret'],
    );
    assert.equal(server.readConfig().alerts.webhooks[0].format, 'ntfy', 'the format is kept with the webhook');
    assert.equal(server.readConfig().alerts.quietMs, 5000);
    assert.equal(server.readConfig().heartbeat.url, 'http://127.0.0.1:9/beat-secret');
    assert.equal(server.readConfig().heartbeat.everyMs, 120000);
    assert.equal(imported.body.state.alerts.configured, true);
    assert.equal(imported.body.state.alerts.webhooks.length, 2);
    assert.equal(imported.body.state.heartbeat.configured, true);
    assert.ok(
      imported.body.state.events.some((event) => event.message.includes('current webhooks kept')),
      'the event log says the webhooks were kept',
    );
    assert.ok(
      imported.body.state.events.some((event) => event.message.includes('current heartbeat kept')),
      'the event log says the heartbeat was kept',
    );

    // A file that sets a webhook field, even to empty, is explicit and replaces them.
    const cleared = await api(server, 'POST', '/api/config/import', {
      config: { ...next, title: 'Cleared', alerts: { webhook: '', webhooks: [] } },
    });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal(cleared.body.keptWebhooks, false);
    assert.equal(server.readConfig().alerts.webhook, '');
    assert.deepEqual(server.readConfig().alerts.webhooks, []);
    assert.equal(cleared.body.state.alerts.configured, false);

    // A heartbeat URL in the upload is explicit: an empty one clears it instead of keeping it.
    const clearedBeat = await api(server, 'POST', '/api/config/import', {
      config: { ...next, title: 'No heartbeat', heartbeat: { url: '' } },
    });
    assert.equal(clearedBeat.status, 200, clearedBeat.text);
    assert.equal(clearedBeat.body.keptHeartbeat, false);
    assert.equal(server.readConfig().heartbeat.url, '');
    assert.equal(clearedBeat.body.state.heartbeat.configured, false);
  });

  test('--check validates the external heartbeat settings', () => {
    const nodes = [{ id: 'a', name: 'a', kind: 'server', tier: 3 }];
    for (const bad of ['http://example.invalid/hook', 1, [], ['https://example.invalid/ping']]) {
      const result = runCli(nodes, '--check', { heartbeat: bad });
      assert.equal(result.status, 1, `heartbeat ${JSON.stringify(bad)} was accepted`);
      assert.match(result.stderr, /"heartbeat" must be an object with url and everyMs/);
    }
    for (const url of ['ftp://example.invalid/ping', 'not a url', 12]) {
      const result = runCli(nodes, '--check', { heartbeat: { url } });
      assert.equal(result.status, 1, `heartbeat url ${JSON.stringify(url)} was accepted`);
      assert.match(result.stderr, /heartbeat\.url must be an http or https URL/);
    }
    for (const everyMs of [0, MIN_EVERY_MS - 1, MAX_EVERY_MS + 1, 1.5, '60000']) {
      const result = runCli(nodes, '--check', {
        heartbeat: { url: 'https://example.invalid/ping', everyMs },
      });
      assert.equal(result.status, 1, `heartbeat everyMs ${JSON.stringify(everyMs)} was accepted`);
      assert.match(result.stderr, /heartbeat\.everyMs must be a whole number of milliseconds/);
    }
    for (const heartbeat of [
      null,
      {},
      { url: '' },
      { url: 'https://example.invalid/ping', everyMs: MIN_EVERY_MS },
      { everyMs: MAX_EVERY_MS },
    ]) {
      const result = runCli(nodes, '--check', { heartbeat });
      assert.equal(result.status, 0, `heartbeat ${JSON.stringify(heartbeat)} was refused: ${result.stderr}`);
    }
  });

  test('--check refuses malformed webhook lists and maintenance windows', () => {
    const nodes = [{ id: 'a', name: 'a', kind: 'server', tier: 3 }];
    const badWebhooks = runCli(nodes, '--check', {
      alerts: { webhooks: [{ id: 'default', name: 'x', url: 'ftp://x' }] },
    });
    assert.equal(badWebhooks.status, 1);
    assert.match(badWebhooks.stderr, /not "default"/);
    assert.match(badWebhooks.stderr, /http or https/);
    const goodWebhooks = runCli(nodes, '--check', {
      alerts: { webhooks: [{ id: 'ops', name: 'Ops', url: 'https://example.invalid/hook' }] },
    });
    assert.equal(goodWebhooks.status, 0, goodWebhooks.stderr);
    assert.match(goodWebhooks.stdout, /ok, 1 node/);

    const badWindow = runCli(nodes, '--check', {
      maintenance: [
        {
          id: 'mw-1',
          start: '2026-12-20T22:00:00Z',
          end: '2026-12-20T21:00:00Z',
          nodes: ['ghost'],
        },
      ],
    });
    assert.equal(badWindow.status, 1);
    assert.match(badWindow.stderr, /end must be after its start/);
    assert.match(badWindow.stderr, /names "ghost"/);

    const badRepeat = runCli(nodes, '--check', {
      maintenance: [
        { id: 'mw-1', start: '2026-12-20T22:00:00Z', end: '2026-12-20T23:00:00Z', repeat: 'monthly' },
        { id: 'mw-2', start: '2026-12-20T22:00:00Z', end: '2026-12-21T23:00:00Z', repeat: 'daily' },
        { id: 'mw-3', start: '2026-12-20T22:00:00Z', end: '2026-12-20T23:00:00Z', until: '2026-12-30T00:00:00Z' },
        {
          id: 'mw-4',
          start: '2026-12-20T22:00:00Z',
          end: '2026-12-20T23:00:00Z',
          repeat: 'weekly',
          until: '2026-12-19T00:00:00Z',
        },
      ],
    });
    assert.equal(badRepeat.status, 1);
    assert.match(badRepeat.stderr, /repeat must be "daily" or "weekly"/);
    assert.match(badRepeat.stderr, /must last less than 24 hours/);
    assert.match(badRepeat.stderr, /until needs a repeat/);
    assert.match(badRepeat.stderr, /until must be after its start/);

    const goodRepeat = runCli(nodes, '--check', {
      maintenance: [
        {
          id: 'mw-1',
          start: '2026-12-20T22:00:00Z',
          end: '2026-12-20T23:00:00Z',
          repeat: 'weekly',
          until: '2027-01-31T00:00:00Z',
        },
      ],
    });
    assert.equal(goodRepeat.status, 0, goodRepeat.stderr);
  });

  test('--check warns when a secret sits in a config others can read', () => {
    const res = runCli([{ id: 'a', name: 'a', kind: 'server', tier: 3 }], '--check', {
      alerts: { webhook: 'https://example.invalid/hook' },
    });

    // A warning is not a problem with the file: install.sh upgrades on a zero exit.
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /can be read by others/);
    assert.match(res.stderr, /alerts\.webhook/);
  });

  test('--check stays quiet about a file the caller says is a template, not a config in use', () => {
    // install.sh checks the checkout before installing it, and the copy it installs 0640 is the
    // one that matters, so it says so instead of the warning inferring anything from the path.
    const nodes = [{ id: 'a', name: 'a', kind: 'server', tier: 3 }];
    const settings = { alerts: { webhook: 'https://example.invalid/hook' } };
    const template = runCli(nodes, '--check', settings, { NETWATCH_CONFIG_TEMPLATE: '1' });
    assert.equal(template.status, 0, template.stderr);
    assert.doesNotMatch(template.stderr, /can be read by others/);
    assert.match(template.stdout, /ok, 1 node/);

    // Only the explicit value silences it: the file is still checked for everything else.
    const other = runCli(null, '--check', settings, { NETWATCH_CONFIG_TEMPLATE: 'no' });
    assert.equal(other.status, 1, other.stdout);
    assert.match(other.stderr, /"nodes" must be an array/);
    assert.match(other.stderr, /can be read by others/);
  });

  describe('add', () => {
    test('adds a monitored host under a parent and tiers it below', async () => {
      const res = await api(server, 'POST', '/api/hosts', {
        name: 'cache-01',
        address: '127.0.0.1',
        type: 'tcp',
        port: 6379,
        parent: 'sw',
      });
      assert.equal(res.status, 201, res.text);
      const added = find(res.body, 'cache-01');
      assert.equal(added.monitored, true);
      assert.equal(added.parent, 'sw');
      assert.equal(added.tier, 3);
      assert.deepEqual(added.check, { type: 'tcp', address: '127.0.0.1', port: 6379 });
      assert.deepEqual(fileNode(server, 'cache-01').check, { type: 'tcp', host: '127.0.0.1', port: 6379, slowMs: 120 });
      assert.equal(fileNode(server, 'cache-01').tier, 3);
    });

    test('attaches a host to the deepest infrastructure node when no parent is given', async () => {
      const res = await api(server, 'POST', '/api/hosts', {
        name: 'cache-02',
        address: '127.0.0.1',
        type: 'ping',
      });
      assert.equal(res.status, 201, res.text);
      assert.equal(find(res.body, 'cache-02').parent, 'sw');
      assert.equal(find(res.body, 'cache-02').tier, 3);
    });

    test('slugs the id and keeps a repeated name distinct', async () => {
      const first = await api(server, 'POST', '/api/hosts', {
        name: 'nas-01',
        address: '127.0.0.1',
        type: 'ping',
        parent: 'sw',
      });
      assert.equal(first.status, 201, first.text);
      const added = first.body.nodes.filter((node) => node.name === 'nas-01');
      assert.equal(added.length, 2);
      const fresh = added.find((node) => node.id !== 'nas-01');
      assert.equal(fresh.id, 'nas-01-2');
      assert.equal(fresh.tier, 3);
    });

    test('adds every infrastructure kind as an unchecked node', async () => {
      for (const [name, kind] of [['edge-cloud', 'cloud'], ['edge-fw', 'firewall'], ['edge-sw', 'switch']]) {
        const res = await api(server, 'POST', '/api/nodes', { name, kind, parent: 'fw', detail: ' test ' });
        assert.equal(res.status, 201, res.text);
        const added = find(res.body, name);
        assert.equal(added.kind, kind);
        assert.equal(added.monitored, false);
        assert.equal(added.check, null);
        assert.equal(added.detail, 'test');
        assert.equal(added.tier, 2);
      }
    });

    test('refuses a kind that is not infrastructure', async () => {
      const res = await api(server, 'POST', '/api/nodes', { name: 'router-01', kind: 'router' });
      refused(res, 400, 'Kind must be cloud, firewall or switch');
    });

    test('refuses names outside one to forty characters', async () => {
      refused(await api(server, 'POST', '/api/hosts', { name: '   ', address: '127.0.0.1', type: 'ping' }), 400, 'Name must be between 1 and 40 characters');
      refused(await api(server, 'POST', '/api/nodes', { name: 'y'.repeat(41), kind: 'switch' }), 400, 'Name must be between 1 and 40 characters');
    });

    test('refuses an unknown parent for a host and for an infra node', async () => {
      refused(
        await api(server, 'POST', '/api/hosts', { name: 'cache-03', address: '127.0.0.1', type: 'ping', parent: 'ghost' }),
        400,
        'Unknown parent node',
      );
      refused(await api(server, 'POST', '/api/nodes', { name: 'edge-02', kind: 'switch', parent: 'ghost' }), 400, 'Unknown parent node');
    });

    test('refuses an incomplete or invalid check', async () => {
      refused(await api(server, 'POST', '/api/hosts', { name: 'cache-04', type: 'ping' }), 400, 'Address is required');
      refused(
        await api(server, 'POST', '/api/hosts', { name: 'cache-05', address: '127.0.0.1', type: 'tcp' }),
        400,
        'Port must be between 1 and 65535',
      );
      refused(
        await api(server, 'POST', '/api/hosts', { name: 'cache-06', address: '-oops', type: 'ping' }),
        400,
        'Address must not start with "-"',
      );
    });

    test('refuses a malformed JSON body', async () => {
      const res = await api(server, 'POST', '/api/hosts', '{"name": "broken",');
      refused(res, 400, 'Invalid JSON body');
    });
  });

  describe('reparent', () => {
    test('moves a node and re-tiers everything beneath it', async () => {
      const before = await api(server, 'GET', '/api/state');
      assert.equal(find(before.body, 'sw').tier, 2);
      assert.equal(find(before.body, 'db-01').tier, 3);

      const res = await api(server, 'PATCH', '/api/nodes/sw', { parent: 'wan' });
      assert.equal(res.status, 200, res.text);
      assert.equal(find(res.body, 'sw').parent, 'wan');
      assert.equal(find(res.body, 'sw').tier, 1);
      assert.equal(find(res.body, 'nas-01').tier, 2);
      assert.equal(find(res.body, 'db-01').tier, 2);
      assert.equal(fileNode(server, 'db-01').tier, 2);
    });

    test('detaches a node to the top level', async () => {
      const res = await api(server, 'PATCH', '/api/nodes/nas-01', { parent: null });
      assert.equal(res.status, 200, res.text);
      assert.equal(find(res.body, 'nas-01').parent, null);
      assert.equal(find(res.body, 'nas-01').tier, 0);
      assert.equal(fileNode(server, 'nas-01').parent, undefined);
    });

    test('treats PUT like PATCH', async () => {
      const res = await api(server, 'PUT', '/api/nodes/nas-01', { parent: 'fw' });
      assert.equal(res.status, 200, res.text);
      assert.equal(find(res.body, 'nas-01').parent, 'fw');
      assert.equal(find(res.body, 'nas-01').tier, 2);
    });

    test('refuses a loop in the topology', async () => {
      const res = await api(server, 'PATCH', '/api/nodes/fw', { parent: 'db-01' });
      refused(res, 400, 'That would put a loop in the topology');
      assert.equal(fileNode(server, 'fw').parent, 'wan');
    });

    test('refuses hanging a node under itself', async () => {
      refused(await api(server, 'PATCH', '/api/nodes/fw', { parent: 'fw' }), 400, 'A node cannot hang under itself');
    });

    test('refuses an unknown parent', async () => {
      refused(await api(server, 'PATCH', '/api/nodes/fw', { parent: 'ghost' }), 400, 'Unknown parent node');
    });

    test('404 for an unknown node', async () => {
      refused(await api(server, 'PATCH', '/api/nodes/ghost', { parent: 'wan' }), 404, 'Node not found');
      refused(await api(server, 'PUT', '/api/nodes/ghost', { parent: 'wan' }), 404, 'Node not found');
    });

    test('refuses an edit that changes nothing', async () => {
      refused(await api(server, 'PATCH', '/api/nodes/sw', {}), 400, 'Nothing to change');
    });
  });

  describe('rename', () => {
    test('renames without changing the id or disturbing the children', async () => {
      const res = await api(server, 'PATCH', '/api/nodes/sw', { name: '  core-sw  ' });
      assert.equal(res.status, 200, res.text);
      assert.equal(find(res.body, 'sw').name, 'core-sw');
      assert.equal(find(res.body, 'db-01').parent, 'sw');
      assert.equal(find(res.body, 'nas-01').parent, 'sw');
      assert.equal(fileNode(server, 'sw').name, 'core-sw');
      assert.equal(fileNode(server, 'sw').tier, 2);
    });

    test('records the rename in the event log', async () => {
      await api(server, 'PATCH', '/api/nodes/sw', { name: 'core-sw' });
      const state = await api(server, 'GET', '/api/state');
      const messages = state.body.events.map((event) => event.message);
      assert.ok(messages.includes('sw renamed to core-sw'), messages.join(' | '));
    });

    test('logs nothing when a save changes nothing', async () => {
      const res = await api(server, 'PATCH', '/api/nodes/sw', { name: 'sw', kind: 'switch' });
      assert.equal(res.status, 200, res.text);
      const messages = res.body.events.map((event) => event.message);
      assert.ok(!messages.some((message) => message.includes('renamed')), messages.join(' | '));
      assert.ok(!messages.some((message) => message.startsWith('sw ')), messages.join(' | '));
    });

    test('refuses a blank or oversized name', async () => {
      refused(await api(server, 'PATCH', '/api/nodes/sw', { name: '   ' }), 400, 'Name must be between 1 and 40 characters');
      refused(await api(server, 'PATCH', '/api/nodes/sw', { name: 'x'.repeat(41) }), 400, 'Name must be between 1 and 40 characters');
    });

    test('can rename and reparent in one request', async () => {
      const res = await api(server, 'PATCH', '/api/nodes/sw', { name: 'core-sw', parent: 'wan' });
      assert.equal(res.status, 200, res.text);
      assert.equal(find(res.body, 'sw').name, 'core-sw');
      assert.equal(find(res.body, 'sw').parent, 'wan');
      assert.equal(find(res.body, 'sw').tier, 1);
    });
  });

  describe('check edits', () => {
    test('changes a TCP target', async () => {
      const res = await api(server, 'PATCH', '/api/nodes/db-01', {
        type: 'tcp',
        address: '10.0.0.5',
        port: 8443,
      });
      assert.equal(res.status, 200, res.text);
      assert.deepEqual(find(res.body, 'db-01').check, { type: 'tcp', address: '10.0.0.5', port: 8443 });
      assert.equal(find(res.body, 'db-01').monitored, true);
      assert.deepEqual(fileNode(server, 'db-01').check, { type: 'tcp', host: '10.0.0.5', port: 8443, slowMs: 120 });
    });

    test('defaults an SNMP port to 161 and keeps the community the editor omits', async () => {
      const added = await api(server, 'POST', '/api/hosts', {
        name: 'snmp-01',
        address: '10.0.0.9',
        type: 'snmp',
        community: 'secret',
        parent: 'sw',
      });
      assert.equal(added.status, 201, added.text);

      const res = await api(server, 'PATCH', '/api/nodes/snmp-01', { type: 'snmp', address: '10.0.0.10' });
      assert.equal(res.status, 200, res.text);
      assert.equal(find(res.body, 'snmp-01').check.port, 161);
      const check = fileNode(server, 'snmp-01').check;
      assert.equal(check.port, 161);
      assert.equal(check.community, 'secret');
      assert.equal(check.host, '10.0.0.10');
    });

    test('keeps the extra OIDs a hand edit gave an SNMP check', async () => {
      const own = await startServer([
        ...baseNodes(),
        {
          id: 'extra-01',
          name: 'extra-01',
          kind: 'server',
          parent: 'sw',
          check: {
            type: 'snmp',
            host: '127.0.0.1',
            oids: {
              temp: '1.3.6.1.2.1.99.1.1.1.4.1',
              load: { oid: '1.3.6.1.2.1.99.1.1.1.5.1', above: 4 },
            },
          },
        },
      ]);
      try {
        const res = await api(own, 'PATCH', '/api/nodes/extra-01', {
          type: 'snmp',
          address: '10.0.0.12',
        });
        assert.equal(res.status, 200, res.text);
        assert.equal(fileNode(own, 'extra-01').check.host, '10.0.0.12');
        assert.deepEqual(fileNode(own, 'extra-01').check.oids, {
          temp: '1.3.6.1.2.1.99.1.1.1.4.1',
          load: { oid: '1.3.6.1.2.1.99.1.1.1.5.1', above: 4 },
        });
      } finally {
        await own.stop();
      }
    });

    test('keeps a dns nameserver and expected answer the caller does not mention', async () => {
      const added = await api(server, 'POST', '/api/hosts', {
        name: 'dns-01',
        type: 'dns',
        address: 'nas.lan',
        server: '192.168.1.1',
        expect: '192.168.1.20',
        parent: 'sw',
      });
      assert.equal(added.status, 201, added.text);
      assert.deepEqual(fileNode(server, 'dns-01').check, {
        type: 'dns',
        host: 'nas.lan',
        slowMs: 100,
        server: '192.168.1.1',
        expect: '192.168.1.20',
      });

      // The state the editor fills its fields from carries both, including the nameserver.
      const state = await api(server, 'GET', '/api/state');
      assert.deepEqual(find(state.body, 'dns-01').check, {
        type: 'dns',
        address: 'nas.lan',
        port: null,
        expect: '192.168.1.20',
        server: '192.168.1.1',
      });

      // A caller that leaves either out keeps what the file already says, so a payload from an
      // older dashboard cannot wipe a hand edit.
      const res = await api(server, 'PATCH', '/api/nodes/dns-01', { type: 'dns', address: 'nas2.lan', parent: 'sw' });
      assert.equal(res.status, 200, res.text);
      assert.equal(find(res.body, 'dns-01').check.expect, '192.168.1.20');
      assert.equal(find(res.body, 'dns-01').check.server, '192.168.1.1');
      assert.deepEqual(fileNode(server, 'dns-01').check, {
        type: 'dns',
        host: 'nas2.lan',
        slowMs: 100,
        server: '192.168.1.1',
        expect: '192.168.1.20',
      });
    });

    test('edits and clears a dns nameserver and expected answer', async () => {
      await api(server, 'POST', '/api/hosts', {
        name: 'dns-02',
        type: 'dns',
        address: 'nas.lan',
        server: '192.168.1.1',
        expect: '192.168.1.20',
        parent: 'sw',
      });

      // What the editor sends once its two dns fields have something in them.
      const edited = await api(server, 'PATCH', '/api/nodes/dns-02', {
        type: 'dns',
        address: 'nas.lan',
        server: '192.168.1.53',
        expect: '192.168.1.30',
        parent: 'sw',
      });
      assert.equal(edited.status, 200, edited.text);
      assert.deepEqual(find(edited.body, 'dns-02').check, {
        type: 'dns',
        address: 'nas.lan',
        port: null,
        expect: '192.168.1.30',
        server: '192.168.1.53',
      });
      assert.deepEqual(fileNode(server, 'dns-02').check, {
        type: 'dns',
        host: 'nas.lan',
        slowMs: 100,
        server: '192.168.1.53',
        expect: '192.168.1.30',
      });

      // Emptying a field is how the editor removes it, so an empty string cannot mean "keep".
      const cleared = await api(server, 'PATCH', '/api/nodes/dns-02', {
        type: 'dns',
        address: 'nas.lan',
        server: '',
        expect: '',
        parent: 'sw',
      });
      assert.equal(cleared.status, 200, cleared.text);
      assert.deepEqual(fileNode(server, 'dns-02').check, { type: 'dns', host: 'nas.lan', slowMs: 100 });
    });

    test('drops a dns nameserver and expected answer when the check becomes another type', async () => {
      await api(server, 'POST', '/api/hosts', {
        name: 'dns-03',
        type: 'dns',
        address: 'nas.lan',
        server: '192.168.1.1',
        expect: '192.168.1.20',
        parent: 'sw',
      });

      // No other check can carry either, so keeping them would fail the config check.
      const switched = await api(server, 'PATCH', '/api/nodes/dns-03', { type: 'tcp', address: '192.168.1.20', port: 443 });
      assert.equal(switched.status, 200, switched.text);
      assert.deepEqual(fileNode(server, 'dns-03').check, { type: 'tcp', host: '192.168.1.20', port: 443, slowMs: 120 });
    });

    test('refuses a dns nameserver or answer it cannot use', async () => {
      refused(
        await api(server, 'PATCH', '/api/nodes/nas-01', { type: 'dns', address: 'nas.lan', server: 'not a name' }),
        400,
        'DNS nameserver must be a hostname or IP address',
      );
      refused(
        await api(server, 'PATCH', '/api/nodes/nas-01', { type: 'dns', address: 'nas.lan', expect: 'not an address' }),
        400,
        'DNS expected answer must be a hostname or IP address',
      );
    });

    test('accepts an HTTP check and normalises the URL', async () => {
      const res = await api(server, 'PATCH', '/api/nodes/nas-01', { type: 'http', address: 'example.lan/health' });
      assert.equal(res.status, 200, res.text);
      assert.equal(find(res.body, 'nas-01').check.type, 'http');
      assert.equal(find(res.body, 'nas-01').check.address, 'http://example.lan/health');
      assert.equal(fileNode(server, 'nas-01').check.url, 'http://example.lan/health');
    });

    test('shows an HTTP check by host and path, with no scheme and no empty path', async () => {
      const path = await api(server, 'PATCH', '/api/nodes/nas-01', { type: 'http', address: 'https://192.168.4.5/health' });
      assert.equal(path.status, 200, path.text);
      assert.equal(find(path.body, 'nas-01').address, '192.168.4.5/health');

      const bare = await api(server, 'PATCH', '/api/nodes/nas-01', { type: 'http', address: 'https://192.168.4.5/' });
      assert.equal(bare.status, 200, bare.text);
      assert.equal(find(bare.body, 'nas-01').address, '192.168.4.5');
    });

    test('refuses a check the server cannot build', async () => {
      refused(
        await api(server, 'PATCH', '/api/nodes/nas-01', { type: 'http', address: 'ftp://example.lan/x' }),
        400,
        'Only http and https URLs are supported',
      );
      refused(
        await api(server, 'PATCH', '/api/nodes/db-01', { type: 'tcp', address: '10.0.0.5', port: 0 }),
        400,
        'Port must be between 1 and 65535',
      );
      refused(
        await api(server, 'PATCH', '/api/nodes/db-01', { type: 'ping', address: '-nope' }),
        400,
        'Address must not start with "-"',
      );
    });

    test('leaves the check alone when a refused edit is rejected', async () => {
      await api(server, 'PATCH', '/api/nodes/db-01', { type: 'tcp', address: '10.0.0.5', port: 0 });
      const state = await api(server, 'GET', '/api/state');
      assert.equal(find(state.body, 'db-01').check.port, 5432);
      assert.deepEqual(fileNode(server, 'db-01').check, { type: 'tcp', host: '127.0.0.1', port: 5432 });
    });

    test('ignores fields the node cannot take', async () => {
      // A monitored host has no kind to change, and naming no check field changes nothing on a
      // node that has none either.
      refused(await api(server, 'PATCH', '/api/nodes/nas-01', { kind: 'switch' }), 400, 'Nothing to change');
      refused(await api(server, 'PATCH', '/api/nodes/sw', { port: 22 }), 400, 'Nothing to change');
    });

    test('changes kind and note on an infrastructure node', async () => {
      const res = await api(server, 'PATCH', '/api/nodes/sw', { kind: 'firewall', detail: 'lab 48-port L3' });
      assert.equal(res.status, 200, res.text);
      assert.equal(find(res.body, 'sw').kind, 'firewall');
      assert.equal(find(res.body, 'sw').detail, 'lab 48-port L3');
      assert.equal(fileNode(server, 'sw').kind, 'firewall');

      const long = await api(server, 'PATCH', '/api/nodes/sw', { detail: 'x'.repeat(90) });
      assert.equal(long.status, 200, long.text);
      assert.equal(find(long.body, 'sw').detail.length, 80);
    });

    test('keeps a host downAfter and note from the dialog, and clears them when asked', async () => {
      const added = await api(server, 'POST', '/api/hosts', {
        name: 'cache-07',
        address: '127.0.0.1',
        type: 'ping',
        parent: 'sw',
        detail: 'edge cache',
        downAfter: 3,
      });
      assert.equal(added.status, 201, added.text);
      assert.equal(find(added.body, 'cache-07').detail, 'edge cache');
      assert.equal(find(added.body, 'cache-07').downAfter, 3);
      assert.equal(fileNode(server, 'cache-07').detail, 'edge cache');
      assert.equal(fileNode(server, 'cache-07').downAfter, 3);

      // The host carries its own count; the alert settings keep the default the dialog opens on.
      const state = await api(server, 'GET', '/api/state');
      assert.equal(find(state.body, 'cache-07').downAfter, 3);
      assert.equal(state.body.alerts.downAfter, 2);

      for (const bad of [0, 11, 1.5, 'two']) {
        refused(
          await api(server, 'PATCH', '/api/nodes/cache-07', {
            type: 'ping',
            address: '127.0.0.1',
            downAfter: bad,
          }),
          400,
          'Down after must be a whole number of checks from 1 to 10',
        );
      }
      refused(
        await api(server, 'POST', '/api/hosts', {
          name: 'cache-08',
          address: '127.0.0.1',
          type: 'ping',
          downAfter: 0,
        }),
        400,
        'Down after must be a whole number of checks from 1 to 10',
      );
      assert.equal(find((await api(server, 'GET', '/api/state')).body, 'cache-07').downAfter, 3);

      const edited = await api(server, 'PATCH', '/api/nodes/cache-07', {
        type: 'ping',
        address: '127.0.0.1',
        downAfter: 5,
      });
      assert.equal(edited.status, 200, edited.text);
      assert.equal(find(edited.body, 'cache-07').downAfter, 5);
      assert.equal(fileNode(server, 'cache-07').downAfter, 5);

      // A null count hands the host back to alerts.downAfter.
      const cleared = await api(server, 'PATCH', '/api/nodes/cache-07', {
        type: 'ping',
        address: '127.0.0.1',
        downAfter: null,
      });
      assert.equal(cleared.status, 200, cleared.text);
      assert.equal(find(cleared.body, 'cache-07').downAfter, null);
      assert.equal('downAfter' in fileNode(server, 'cache-07'), false);

      // Clearing the check clears the count that only means something while checking.
      await api(server, 'PATCH', '/api/nodes/cache-07', { type: 'ping', address: '127.0.0.1', downAfter: 4 });
      const unchecked = await api(server, 'PATCH', '/api/nodes/cache-07', { type: '' });
      assert.equal(unchecked.status, 200, unchecked.text);
      assert.equal('check' in fileNode(server, 'cache-07'), false);
      assert.equal('downAfter' in fileNode(server, 'cache-07'), false);
    });

    test('refuses an invalid infrastructure kind', async () => {
      refused(await api(server, 'PATCH', '/api/nodes/sw', { kind: 'router' }), 400, 'Kind must be cloud, firewall or switch');
    });
  });

  describe('removal', () => {
    test('removes a leaf without a mode', async () => {
      const res = await api(server, 'DELETE', '/api/nodes/db-01');
      assert.equal(res.status, 200, res.text);
      assert.equal(find(res.body, 'db-01'), undefined);
      assert.equal(fileNode(server, 'db-01'), undefined);
    });

    test('409 when children would be orphaned, leaving the file untouched', async () => {
      const before = server.readConfigText();
      const res = await api(server, 'DELETE', '/api/nodes/sw');
      refused(res, 409, 'sw still has 2 nodes attached');
      assert.deepEqual([...res.body.children].sort(), ['db-01', 'nas-01']);
      assert.equal(server.readConfigText(), before);
      const state = await api(server, 'GET', '/api/state');
      assert.ok(find(state.body, 'sw'));
      assert.ok(find(state.body, 'nas-01'));
    });

    test('keep reattaches direct children to the removed node parent', async () => {
      const res = await api(server, 'DELETE', '/api/nodes/sw?mode=keep');
      assert.equal(res.status, 200, res.text);
      assert.equal(find(res.body, 'sw'), undefined);
      assert.equal(find(res.body, 'nas-01').parent, 'fw');
      assert.equal(find(res.body, 'db-01').parent, 'fw');
      assert.equal(find(res.body, 'db-01').tier, 2);
    });

    test('keep on the root lifts its children to the top level', async () => {
      const res = await api(server, 'DELETE', '/api/nodes/wan?mode=keep');
      assert.equal(res.status, 200, res.text);
      assert.equal(find(res.body, 'wan'), undefined);
      assert.equal(find(res.body, 'fw').parent, null);
      assert.equal(find(res.body, 'fw').tier, 0);
      assert.equal(find(res.body, 'sw').tier, 1);
      assert.equal(fileNode(server, 'fw').parent, undefined);
    });

    test('subtree removes the node and every descendant', async () => {
      const res = await api(server, 'DELETE', '/api/nodes/fw?mode=subtree');
      assert.equal(res.status, 200, res.text);
      assert.deepEqual(res.body.nodes.map((node) => node.id), ['wan']);
      assert.equal(find(res.body, 'sw'), undefined);
      assert.equal(fileNode(server, 'nas-01'), undefined);
      assert.deepEqual(server.readConfig().nodes.map((node) => node.id), ['wan']);
    });

    test('refuses an unknown mode', async () => {
      refused(await api(server, 'DELETE', '/api/nodes/nas-01?mode=nuke'), 400, 'mode must be keep or subtree');
    });

    test('404 for an unknown node', async () => {
      refused(await api(server, 'DELETE', '/api/nodes/ghost'), 404, 'Node not found');
      refused(await api(server, 'DELETE', '/api/nodes/ghost?mode=keep'), 404, 'Node not found');
    });
  });

  describe('failed saves', () => {
    test('a refused write leaves the node unchanged in memory and on disk', async () => {
      const before = server.readConfigText();
      // Saves go through network.json.tmp, so the directory is what has to be unwritable.
      fs.chmodSync(server.dir, 0o500);
      try {
        const added = await api(server, 'POST', '/api/nodes', { name: 'ghost-sw', kind: 'switch', parent: 'sw' });
        assert.equal(added.status, 500, added.text);
        assert.match(added.body.error, /^Could not save config: /);

        const afterAdd = await api(server, 'GET', '/api/state');
        assert.equal(find(afterAdd.body, 'ghost-sw'), undefined);
        assert.equal(afterAdd.body.nodes.length, 5);
        assert.equal(server.readConfigText(), before);

        const renamed = await api(server, 'PATCH', '/api/nodes/sw', { name: 'renamed-sw' });
        assert.equal(renamed.status, 500, renamed.text);
        assert.match(renamed.body.error, /^Could not save config: /);

        const afterRename = await api(server, 'GET', '/api/state');
        assert.equal(find(afterRename.body, 'sw').name, 'sw');
        assert.equal(find(afterRename.body, 'db-01').parent, 'sw');
        assert.equal(server.readConfigText(), before);
      } finally {
        fs.chmodSync(server.dir, 0o700);
      }
    });
  });

  describe('config check', () => {
    test('accepts a clean file and starts nothing', () => {
      const result = runCli(baseNodes(), '--check');
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /ok, 5 nodes/);
      assert.doesNotMatch(result.stdout + result.stderr, /listening/);
    });

    test('refuses a node list that is not an array', () => {
      // The loader replaces these with [] so the monitor can run; the check must still say so.
      for (const nodes of [{}, 'nope', undefined]) {
        const result = runCli(nodes, '--check');
        assert.equal(result.status, 1, result.stdout);
        assert.match(result.stderr, /"nodes" must be an array/);
        assert.doesNotMatch(result.stderr, /ok, 0 nodes/);
      }
    });

    test('refuses a downAfter that is not a count of checks', () => {
      const nodes = [{ id: 'a', name: 'a', kind: 'server', tier: 3 }];
      for (const bad of [0, 11, 1.5, '2']) {
        const result = runCli(nodes, '--check', { alerts: { downAfter: bad } });
        assert.equal(result.status, 1, `downAfter ${JSON.stringify(bad)} was accepted`);
        assert.match(result.stderr, /alerts\.downAfter must be a whole number of checks from 1 to 10/);
      }
      const good = runCli(nodes, '--check', { alerts: { downAfter: 3 } });
      assert.equal(good.status, 0, good.stderr);
    });

    test('refuses a host downAfter that is not a count of checks', () => {
      const host = (downAfter) => [{ id: 'a', name: 'a', kind: 'server', tier: 3, downAfter }];
      for (const bad of [0, 11, 1.5, '2']) {
        const result = runCli(host(bad), '--check');
        assert.equal(result.status, 1, `host downAfter ${JSON.stringify(bad)} was accepted`);
        assert.match(result.stderr, /node "a" downAfter must be a whole number of checks from 1 to 10/);
      }
      const good = runCli(host(3), '--check');
      assert.equal(good.status, 0, good.stderr);
    });

    test('names every problem in the file and exits one', () => {
      const result = runCli([
        { id: 'wan', name: 'wan', kind: 'cloud' },
        { id: 'orphan', name: 'orphan', kind: 'switch', parent: 'ghost' },
        { id: 'b', name: 'b', kind: 'switch', parent: 'c' },
        { id: 'c', name: 'c', kind: 'switch', parent: 'b' },
        { id: 'dup', name: 'dup', kind: 'switch' },
        { id: 'dup', name: 'dup again', kind: 'switch' },
        { id: 'router', name: 'router', kind: 'router' },
        { id: 'noport', name: 'noport', check: { type: 'tcp', host: '127.0.0.1' } },
        { id: 'badcheck', name: 'badcheck', check: { type: 'ftp', host: '127.0.0.1' } },
        { id: 'bad-expect', name: 'bad-expect', check: { type: 'http', url: 'http://127.0.0.1/', expect: { status: 9 } } },
        { id: 'no-name', kind: 'switch', name: '' },
      ], '--check');
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /"orphan" hangs under "ghost", which does not exist/);
      assert.match(result.stderr, /nodes "b" and "c" form a parent cycle/);
      assert.match(result.stderr, /node id "dup" is used twice/);
      assert.match(result.stderr, /"router", which is not one of/);
      assert.match(result.stderr, /needs a TCP port between 1 and 65535/);
      assert.match(result.stderr, /check type "ftp"/);
      assert.match(result.stderr, /expects a status outside 100 to 599/);
      assert.match(result.stderr, /needs a name of 1 to 40 characters/);
    });

    test('accepts extra OIDs as a map of labels to OIDs', () => {
      const result = runCli(
        [
          {
            id: 'nas',
            name: 'nas',
            kind: 'server',
            check: {
              type: 'snmp',
              host: '127.0.0.1',
              oids: {
                temp: '1.3.6.1.2.1.99.1.1.1.4.1',
                load: { oid: '1.3.6.1.2.1.99.1.1.1.5.1', above: 4 },
              },
            },
          },
        ],
        '--check',
      );
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /ok, 1 node/);
    });

    test('refuses extra OIDs that are not a map of labels to OIDs', () => {
      const result = runCli(
        [
          {
            id: 'nas',
            name: 'nas',
            kind: 'server',
            check: { type: 'snmp', host: '127.0.0.1', oids: { temp: 'not-an-oid' } },
          },
          {
            id: 'web',
            name: 'web',
            kind: 'server',
            check: { type: 'http', url: 'http://127.0.0.1/', oids: { temp: '1.3.6.1.2.1.1.1.0' } },
          },
          {
            id: 'hot',
            name: 'hot',
            kind: 'server',
            check: {
              type: 'snmp',
              host: '127.0.0.1',
              oids: { temp: { oid: '1.3.6.1.2.1.99.1.1.1.4.1', above: '70' } },
            },
          },
        ],
        '--check',
      );
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /"nas" has an extra OID "not-an-oid" that is not a dotted number/);
      assert.match(result.stderr, /"web" has extra OIDs, which only snmp checks use/);
      assert.match(result.stderr, /"hot" needs a number for "above" on its extra OID "temp"/);
    });
  });

  describe('probe', () => {
    test('checks every host live and exits zero when they answer', async () => {
      const listener = net.createServer((socket) => socket.destroy());
      await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
      const { port } = listener.address();
      try {
        const result = runCli(
          [{ id: 'up', name: 'up', kind: 'server', check: { type: 'tcp', host: '127.0.0.1', port } }],
          '--probe',
          { timeoutMs: 300 },
        );
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /✓ up \(127\.0\.0\.1:\d+\) — \d+ ms/);
        assert.match(result.stdout, /1\/1 hosts answered/);
        // A probe checks and exits; it never starts the dashboard.
        assert.doesNotMatch(result.stdout + result.stderr, /listening/);
      } finally {
        await new Promise((resolve) => listener.close(resolve));
      }
    });

    test('exits one when a host does not answer', async () => {
      // The config says demo; a probe always runs the real checks.
      const port = await freePort();
      const result = runCli(
        [{ id: 'down', name: 'down', kind: 'server', check: { type: 'tcp', host: '127.0.0.1', port } }],
        '--probe',
        { timeoutMs: 300 },
      );
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stdout, /✗ down \(127\.0\.0\.1:\d+\) — connection refused/);
      assert.match(result.stdout, /0\/1 hosts answered/);
    });
  });

  describe('snmp walk', () => {
    test('explains a missing node, one that is not SNMP, and a call with no node', () => {
      const missing = runCli(baseNodes(), '--snmp-walk', {}, {}, ['ghost']);
      assert.equal(missing.status, 1);
      assert.match(missing.stderr, /no node "ghost"/);

      const noNode = runCli(baseNodes(), '--snmp-walk');
      assert.equal(noNode.status, 1);
      assert.match(noNode.stderr, /usage: node server\.js --snmp-walk <node id> \[root OID\]/);

      const notSnmp = runCli(baseNodes(), '--snmp-walk', {}, {}, ['nas-01']);
      assert.equal(notSnmp.status, 1);
      assert.match(notSnmp.stderr, /nas-01 \(nas-01\) has no SNMP check to walk/);
    });

    test('names the reason when the walked agent does not answer', async () => {
      // Bound but silent: the packet is delivered, and nothing comes back.
      const agent = dgram.createSocket('udp4');
      await new Promise((resolve) => agent.bind(0, '127.0.0.1', resolve));
      try {
        const result = runCli(
          [{ id: 'nas', name: 'nas', kind: 'server', check: { type: 'snmp', host: '127.0.0.1', port: agent.address().port } }],
          '--snmp-walk',
          { timeoutMs: 100 },
          {},
          ['nas'],
        );
        assert.equal(result.status, 1, result.stdout);
        assert.match(result.stderr, /✗ nas \(127\.0\.0\.1:\d+\) — no SNMP response \(timed out\)/);
      } finally {
        agent.close();
      }
    });

    test('prints the header, every object and the count for a live agent', async () => {
      const objects = [
        ['1.3.6.1.2.1.1.1.0', ber(0x04, Buffer.from('TrueNAS-SCALE-24.04'))],
        ['1.3.6.1.2.1.1.3.0', ber(0x43, unsignedBytes(123456700))],
        ['1.3.6.1.2.1.2.2.1.6.1', ber(0x04, Buffer.from([0x00, 0x11, 0x22, 0x33, 0x44, 0x55]))],
      ];
      const root = '1.3.6.1.2';
      const agent = await fakeAgent((request) => nextInTable(request, objects, root));
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netwatch-walk-'));
      const config = path.join(dir, 'network.json');
      fs.writeFileSync(
        config,
        `${JSON.stringify(
          {
            mode: 'demo',
            timeoutMs: 1000,
            nodes: [
              { id: 'nas', name: 'nas-01', kind: 'server', check: { type: 'snmp', host: '127.0.0.1', port: agent.port } },
            ],
          },
          null,
          2,
        )}\n`,
      );

      try {
        // Spawned rather than runCli: spawnSync would stop this process from answering the agent.
        // The root is the second argument, and one outside the default proves it is read: the MAC
        // address below sits under 1.2.2, which the default root would leave out.
        const child = spawn(process.execPath, [SERVER, '--snmp-walk', 'nas', root], {
          env: { ...process.env, CONFIG: config },
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += chunk;
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk;
        });
        const code = await new Promise((resolve) => child.on('close', resolve));

        assert.equal(code, 0, stderr);
        assert.deepEqual(stdout.trimEnd().split('\n'), [
          `nas-01 — 127.0.0.1:${agent.port}, SNMPv2c, from ${root}`,
          '1.3.6.1.2.1.1.1.0 = "TrueNAS-SCALE-24.04"',
          '1.3.6.1.2.1.1.3.0 = 123456700',
          '1.3.6.1.2.1.2.2.1.6.1 = 0x001122334455',
          '3 objects',
        ]);
      } finally {
        closeAgents();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('snmp walk endpoint', () => {
    // The dashboard's Walk button: the same read --snmp-walk makes, through the API.
    test('lists the objects of the saved check as lines a page can show', async () => {
      const objects = [
        ['1.3.6.1.2.1.1.1.0', ber(0x04, Buffer.from('TrueNAS-SCALE-24.04'))],
        ['1.3.6.1.2.1.1.3.0', ber(0x43, unsignedBytes(123456700))],
        ['1.3.6.1.2.1.2.2.1.6.1', ber(0x04, Buffer.from([0x00, 0x11, 0x22, 0x33, 0x44, 0x55]))],
      ];
      const agent = await fakeAgent((request) => nextInTable(request, objects, '1.3.6.1.2.1'));
      try {
        const added = await api(server, 'POST', '/api/hosts', {
          name: 'snmp-01',
          address: '127.0.0.1',
          type: 'snmp',
          port: agent.port,
          parent: 'sw',
        });
        assert.equal(added.status, 201, added.text);

        const res = await api(server, 'POST', '/api/snmp/walk', { node: find(added.body, 'snmp-01').id });
        assert.equal(res.status, 200, res.text);
        assert.equal(res.body.address, `127.0.0.1:${agent.port}`);
        assert.equal(res.body.truncated, false);
        assert.deepEqual(res.body.objects, [
          { oid: '1.3.6.1.2.1.1.1.0', value: 'TrueNAS-SCALE-24.04' },
          { oid: '1.3.6.1.2.1.1.3.0', value: '123456700' },
          { oid: '1.3.6.1.2.1.2.2.1.6.1', value: '0x001122334455' },
        ]);
      } finally {
        closeAgents();
      }
    });

    test('refuses a node that is not there or has no SNMP check', async () => {
      refused(await api(server, 'POST', '/api/snmp/walk', { node: 'ghost' }), 404, 'Node not found');
      refused(
        await api(server, 'POST', '/api/snmp/walk', { node: 'nas-01' }),
        400,
        'nas-01 has no SNMP check',
      );
    });

    test('answers 502 with the reason a walk failed', async () => {
      const agent = await fakeAgent(() => null);
      try {
        const added = await api(server, 'POST', '/api/hosts', {
          name: 'silent-01',
          address: '127.0.0.1',
          type: 'snmp',
          port: agent.port,
          parent: 'sw',
        });
        assert.equal(added.status, 201, added.text);
        refused(await api(server, 'POST', '/api/snmp/walk', { node: 'silent-01' }), 502, 'no SNMP response (timed out)');
      } finally {
        closeAgents();
      }
    });
  });

  describe('extra OIDs', () => {
    // A check that reads OIDs of its own, one of them with a limit, so an add has something to keep.
    const withSnmp = (oids) => [
      ...baseNodes(),
      {
        id: 'nas-02',
        name: 'nas-02',
        kind: 'server',
        tier: 3,
        parent: 'sw',
        check: { type: 'snmp', host: '127.0.0.1', oids },
      },
    ];

    test('adds a walked OID to a check and leaves the one with a limit alone', async () => {
      const own = await startServer(withSnmp({ load: { oid: '1.3.6.1.2.1.99.1.1.1.5.1', above: 4 } }));
      try {
        const res = await api(own, 'POST', '/api/nodes/nas-02/oids', {
          label: 'temp',
          oid: '1.3.6.1.2.1.99.1.1.1.4.1',
        });
        assert.equal(res.status, 200, res.text);
        // The add lands in the file, and the entry that carried a limit keeps it.
        const check = fileNode(own, 'nas-02').check;
        assert.equal(check.host, '127.0.0.1');
        assert.deepEqual(check.oids, {
          load: { oid: '1.3.6.1.2.1.99.1.1.1.5.1', above: 4 },
          temp: '1.3.6.1.2.1.99.1.1.1.4.1',
        });
      } finally {
        await own.stop();
      }
    });

    test('refuses a label or an OID the check already reads, and an eleventh OID', async () => {
      const ten = {};
      for (let index = 0; index < 10; index += 1) ten[`oid${index}`] = `1.3.6.1.2.1.99.1.1.1.${index}.1`;
      const own = await startServer(withSnmp(ten));
      try {
        refused(
          await api(own, 'POST', '/api/nodes/nas-02/oids', { label: 'oid0', oid: '1.3.6.1.2.1.99.2.1.1.4.1' }),
          400,
          'An OID is already read as "oid0"',
        );
        refused(
          await api(own, 'POST', '/api/nodes/nas-02/oids', { label: 'again', oid: '1.3.6.1.2.1.99.1.1.1.3.1' }),
          400,
          'That OID is already read as "oid3"',
        );
        refused(
          await api(own, 'POST', '/api/nodes/nas-02/oids', { label: 'temp', oid: '1.3.6.1.2.1.99.2.1.1.4.1' }),
          400,
          'An SNMP check reads at most 10 extra OIDs',
        );
        // None of the three changed the file.
        assert.equal(Object.keys(fileNode(own, 'nas-02').check.oids).length, 10);
      } finally {
        await own.stop();
      }
    });

    test('refuses a bad label, a bad OID, a host without an SNMP check and an unknown node', async () => {
      const own = await startServer(withSnmp());
      try {
        const oid = '1.3.6.1.2.1.1.1.0';
        refused(
          await api(own, 'POST', '/api/nodes/nas-02/oids', { label: '   ', oid }),
          400,
          'Label must be between 1 and 24 characters',
        );
        refused(
          await api(own, 'POST', '/api/nodes/nas-02/oids', { label: 'x'.repeat(25), oid }),
          400,
          'Label must be between 1 and 24 characters',
        );
        refused(
          await api(own, 'POST', '/api/nodes/nas-02/oids', { label: 'descr', oid: 'not-an-oid' }),
          400,
          'OID must be a dotted number',
        );
        refused(
          await api(own, 'POST', '/api/nodes/nas-01/oids', { label: 'descr', oid }),
          400,
          'nas-01 has no SNMP check',
        );
        refused(await api(own, 'POST', '/api/nodes/ghost/oids', { label: 'descr', oid }), 404, 'Node not found');
      } finally {
        await own.stop();
      }
    });

    test('points a label at another OID and keeps the limit it warns above', async () => {
      const own = await startServer(
        withSnmp({
          load: { oid: '1.3.6.1.2.1.99.1.1.1.5.1', above: 4 },
          temp: '1.3.6.1.2.1.99.2.1.1.4.1',
        }),
      );
      try {
        const moved = await api(own, 'PUT', '/api/nodes/nas-02/oids/load', {
          oid: '1.3.6.1.2.1.99.1.1.1.6.1',
        });
        assert.equal(moved.status, 200, moved.text);
        // The limit is the label's, not the OID's, so the new OID keeps it and the other entry is untouched.
        assert.deepEqual(fileNode(own, 'nas-02').check.oids, {
          load: { oid: '1.3.6.1.2.1.99.1.1.1.6.1', above: 4 },
          temp: '1.3.6.1.2.1.99.2.1.1.4.1',
        });

        // A refusal changes nothing, so the OID the label read before is still the one in the file.
        refused(
          await api(own, 'PUT', '/api/nodes/nas-02/oids/load', { oid: '1.3.6.1.2.1.99.2.1.1.4.1' }),
          400,
          'That OID is already read as "temp"',
        );
        refused(
          await api(own, 'PUT', '/api/nodes/nas-02/oids/load', { oid: 'not-an-oid' }),
          400,
          'OID must be a dotted number',
        );
        refused(
          await api(own, 'PUT', '/api/nodes/nas-02/oids/ghost', { oid: '1.3.6.1.2.1.99.1.1.1.7.1' }),
          404,
          'No extra OID is read as "ghost"',
        );
        refused(
          await api(own, 'PUT', '/api/nodes/nas-01/oids/load', { oid: '1.3.6.1.2.1.99.1.1.1.7.1' }),
          400,
          'nas-01 has no SNMP check',
        );
        assert.equal(fileNode(own, 'nas-02').check.oids.load.oid, '1.3.6.1.2.1.99.1.1.1.6.1');
      } finally {
        await own.stop();
      }
    });

    test('sets, changes and clears the limit a label warns above', async () => {
      const own = await startServer(
        withSnmp({
          load: { oid: '1.3.6.1.2.1.99.1.1.1.5.1', above: 4 },
          temp: '1.3.6.1.2.1.99.2.1.1.4.1',
        }),
      );
      try {
        // A label read without a limit gains one, and the OID it reads does not move.
        const set = await api(own, 'PUT', '/api/nodes/nas-02/oids/temp', { above: 70 });
        assert.equal(set.status, 200, set.text);
        assert.deepEqual(fileNode(own, 'nas-02').check.oids.temp, {
          oid: '1.3.6.1.2.1.99.2.1.1.4.1',
          above: 70,
        });
        // A second PUT changes the number and keeps the OID.
        assert.equal((await api(own, 'PUT', '/api/nodes/nas-02/oids/temp', { above: 80 })).status, 200);
        assert.deepEqual(fileNode(own, 'nas-02').check.oids.temp, {
          oid: '1.3.6.1.2.1.99.2.1.1.4.1',
          above: 80,
        });
        // An empty field reaches here as a null, and the entry goes back to a bare OID.
        assert.equal((await api(own, 'PUT', '/api/nodes/nas-02/oids/temp', { above: null })).status, 200);
        assert.equal(fileNode(own, 'nas-02').check.oids.temp, '1.3.6.1.2.1.99.2.1.1.4.1');
        // The entry that already had a limit is untouched by any of the three.
        assert.deepEqual(fileNode(own, 'nas-02').check.oids.load, {
          oid: '1.3.6.1.2.1.99.1.1.1.5.1',
          above: 4,
        });
        // The editor builds its saved-reading list from the snapshot, so the map travels with it.
        const state = await api(own, 'GET', '/api/state');
        assert.deepEqual(find(state.body, 'nas-02').check.oids, {
          load: { oid: '1.3.6.1.2.1.99.1.1.1.5.1', above: 4 },
          temp: '1.3.6.1.2.1.99.2.1.1.4.1',
        });
      } finally {
        await own.stop();
      }
    });

    test('refuses a limit that is not a number and a PUT that names nothing', async () => {
      const own = await startServer(withSnmp({ temp: '1.3.6.1.2.1.99.2.1.1.4.1' }));
      try {
        refused(
          await api(own, 'PUT', '/api/nodes/nas-02/oids/temp', { above: '70' }),
          400,
          'Limit must be a number',
        );
        refused(
          await api(own, 'PUT', '/api/nodes/nas-02/oids/temp', { above: true }),
          400,
          'Limit must be a number',
        );
        refused(await api(own, 'PUT', '/api/nodes/nas-02/oids/temp', {}), 400, 'Name an OID or a limit');
        // None of the three changed the file.
        assert.equal(fileNode(own, 'nas-02').check.oids.temp, '1.3.6.1.2.1.99.2.1.1.4.1');
      } finally {
        await own.stop();
      }
    });

    test('removes an extra OID by an encoded label and drops the map with the last one', async () => {
      const own = await startServer(
        withSnmp({
          'disk space': '1.3.6.1.2.1.99.2.1.1.4.1',
          temp: '1.3.6.1.2.1.99.1.1.1.5.1',
        }),
      );
      try {
        const removed = await api(own, 'DELETE', `/api/nodes/nas-02/oids/${encodeURIComponent('disk space')}`);
        assert.equal(removed.status, 200, removed.text);
        assert.deepEqual(fileNode(own, 'nas-02').check.oids, { temp: '1.3.6.1.2.1.99.1.1.1.5.1' });

        // The config refuses an empty map, so the last removal takes the field with it.
        assert.equal((await api(own, 'DELETE', '/api/nodes/nas-02/oids/temp')).status, 200);
        assert.equal(fileNode(own, 'nas-02').check.oids, undefined);
        refused(
          await api(own, 'DELETE', '/api/nodes/nas-02/oids/temp'),
          404,
          'No extra OID is read as "temp"',
        );
      } finally {
        await own.stop();
      }
    });
  });

  describe('http expectations', () => {
    test('stores an expect block and keeps it in the file', async () => {
      const added = await api(server, 'POST', '/api/hosts', {
        name: 'health',
        address: 'http://127.0.0.1:9/health',
        parent: 'sw',
        expect: { status: 200, contains: 'ok' },
      });
      assert.equal(added.status, 201, added.text);
      assert.deepEqual(find(added.body, 'health').check.expect, { status: 200, contains: 'ok' });
      const stored = server.readConfig().nodes.find((node) => node.name === 'health');
      assert.deepEqual(stored.check.expect, { status: 200, contains: 'ok' });
    });

    test('refuses an expect block on anything but http', async () => {
      refused(
        await api(server, 'POST', '/api/hosts', {
          name: 'tcp-expect',
          address: '127.0.0.1',
          type: 'tcp',
          port: 9,
          parent: 'sw',
          expect: { status: 200 },
        }),
        400,
        'Only http checks take an expect block',
      );
    });

    test('refuses an impossible expected status', async () => {
      refused(
        await api(server, 'POST', '/api/hosts', {
          name: 'bad-status',
          address: 'http://127.0.0.1:9/',
          parent: 'sw',
          expect: { status: 99 },
        }),
        400,
        'Expected status must be between 100 and 599',
      );
    });
  });

  describe('stream', () => {
    test('opens an event stream and pushes an edit to the open client', async () => {
      const controller = new AbortController();
      const res = await fetch(`${server.base}/api/stream`, { signal: controller.signal });
      try {
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-type'), /text\/event-stream/);
        assert.match(res.headers.get('cache-control'), /no-cache/);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        const nextFrame = async (match) => {
          const deadline = Date.now() + 8000;
          while (Date.now() < deadline) {
            let index;
            while ((index = buffer.indexOf('\n\n')) >= 0) {
              const block = buffer.slice(0, index);
              buffer = buffer.slice(index + 2);
              const line = block.split('\n').find((entry) => entry.startsWith('data: '));
              if (!line) continue;
              const frame = JSON.parse(line.slice(6));
              if (match(frame)) return frame;
            }
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
          }
          throw new Error('no matching frame arrived');
        };

        const first = await nextFrame(() => true);
        assert.equal(first.nodes.length, 5);
        assert.equal(first.mode, 'demo');

        const renamed = await api(server, 'PATCH', '/api/nodes/sw', { name: 'stream-sw' });
        assert.equal(renamed.status, 200);

        const updated = await nextFrame((frame) => frame.nodes.some((node) => node.name === 'stream-sw'));
        assert.equal(updated.nodes.length, 5);
      } finally {
        controller.abort();
      }
    });
  });

  describe('mutes and other refusals', () => {
    test('mutes a host and refuses a bad duration', async () => {
      const muted = await api(server, 'POST', '/api/hosts/nas-01/mute', { minutes: 30 });
      assert.equal(muted.status, 200, muted.text);
      assert.ok(find(muted.body, 'nas-01').mutedUntil > muted.body.now);

      refused(await api(server, 'POST', '/api/hosts/nas-01/mute', { minutes: 9999 }), 400, 'Minutes must be between 0 and 1440');
      refused(await api(server, 'POST', '/api/hosts/ghost/mute', { minutes: 30 }), 404, 'Host not found');
    });

    test('mutes everything and refuses a bad duration', async () => {
      const muted = await api(server, 'POST', '/api/mute', { minutes: 15 });
      assert.equal(muted.status, 200, muted.text);
      assert.ok(muted.body.mutedUntil > muted.body.now);

      refused(await api(server, 'POST', '/api/mute', { minutes: -1 }), 400, 'Minutes must be between 0 and 1440');
    });

    test('refuses a test alert with no webhook configured', async () => {
      refused(
        await api(server, 'POST', '/api/alerts/test'),
        400,
        'Alerts are off — set alerts.webhook or alerts.email in network.json, or NETWATCH_WEBHOOK',
      );
    });

    test('reports the email settings but never the password', async () => {
      const relay = await smtpServer();
      try {
        const mail = await startServer(baseNodes(), {}, { alerts: { email: emailBlock(relay.port) } });
        try {
          const state = await api(mail, 'GET', '/api/state');
          assert.equal(state.status, 200);
          assert.equal(state.body.alerts.email.configured, true);
          assert.equal(state.body.alerts.email.recipients, 1);
          // The dialog shows the block, so an address is on the wire — but no password, and the
          // block is the one the file holds.
          assert.equal(state.body.alerts.email.host, '127.0.0.1');
          assert.deepEqual(state.body.alerts.email.to, ['ops@lab.test']);
          assert.equal(state.body.alerts.email.tls, 'none');
          assert.equal(state.body.alerts.email.hasPassword, false, 'only whether a password exists is reported');
          assert.equal(state.body.alerts.configured, false, 'no webhook is set');
          assert.equal(state.body.alerts.enabled, false, 'demo mode delivers nothing');
          assert.doesNotMatch(state.text, /"(?:password|secret)"\s*:/i, 'no secret is ever a field of the state');
        } finally {
          await mail.stop();
        }
      } finally {
        await relay.close();
      }
    });

    test('sets, keeps and clears the email block from the dashboard', async () => {
      const block = { host: '127.0.0.1', port: 2525, tls: 'none', from: 'netwatch@lab.test', to: ['ops@lab.test'] };

      const saved = await api(server, 'POST', '/api/alerts', { email: block });
      assert.equal(saved.status, 200, saved.text);
      assert.equal(saved.body.alerts.email.configured, true);
      assert.deepEqual(server.readConfig().alerts.email, block, 'stored without any password');
      assert.doesNotMatch(server.readConfigText(), /password/i);

      // A webhook save must not drop the mailbox that was just set.
      const withWebhook = await api(server, 'POST', '/api/alerts', { webhook: 'http://127.0.0.1:9/hook' });
      assert.equal(withWebhook.status, 200, withWebhook.text);
      assert.equal(withWebhook.body.alerts.email.configured, true);
      assert.deepEqual(server.readConfig().alerts.email, block);

      // A block that names a user without the environment password is refused, and what works stays.
      const refusedEmail = await api(server, 'POST', '/api/alerts', { email: { ...block, user: 'netwatch' } });
      assert.equal(refusedEmail.status, 400, refusedEmail.text);
      assert.match(refusedEmail.text, /NETWATCH_SMTP_PASSWORD/);
      assert.deepEqual(server.readConfig().alerts.email, block);

      const cleared = await api(server, 'POST', '/api/alerts', { email: null });
      assert.equal(cleared.status, 200, cleared.text);
      assert.equal(cleared.body.alerts.email.configured, false);
      assert.equal('email' in (server.readConfig().alerts || {}), false, 'the block is gone from the file');
    });

    test('sends a test alert to the mailbox when only an address is set', async () => {
      const relay = await smtpServer();
      try {
        const mail = await startServer(baseNodes(), { MODE: '' }, { alerts: { email: emailBlock(relay.port) } });
        try {
          const live = await api(mail, 'POST', '/api/mode', { mode: 'live' });
          assert.equal(live.status, 200, live.text);

          const sent = await api(mail, 'POST', '/api/alerts/test');
          assert.equal(sent.status, 200, sent.text);
          assert.equal(sent.body.webhook, null, 'there is no webhook to test');
          assert.equal(sent.body.email.ok, true);

          await waitFor(() => relay.received.length === 1, mail.log);
          assert.match(relay.received[0].message, /Test alert from netwatch/);
        } finally {
          await mail.stop();
        }
      } finally {
        await relay.close();
      }
    });

    test('a reload adopts an email block, and keeps the working one when the new one fails', async () => {
      const relay = await smtpServer();
      try {
        const mail = await startServer(baseNodes(), { MODE: '' });
        try {
          const withEmail = { ...mail.readConfig(), alerts: { email: emailBlock(relay.port) } };
          fs.writeFileSync(mail.configPath, `${JSON.stringify(withEmail, null, 2)}\n`);
          const adopted = await api(mail, 'POST', '/api/reload');
          assert.equal(adopted.status, 200, adopted.text);
          assert.ok(adopted.body.changed.includes('email alerts'), adopted.text);

          const state = await api(mail, 'GET', '/api/state');
          assert.equal(state.body.alerts.email.configured, true);

          // A block that names a user but leaves the environment password empty is not adopted,
          // and the address that was working stays configured.
          const broken = {
            ...mail.readConfig(),
            alerts: { email: { ...emailBlock(relay.port), user: 'netwatch' } },
          };
          fs.writeFileSync(mail.configPath, `${JSON.stringify(broken, null, 2)}\n`);
          const refused = await api(mail, 'POST', '/api/reload');
          assert.equal(refused.status, 422, refused.text);
          assert.match(refused.text, /NETWATCH_SMTP_PASSWORD/);

          const after = await api(mail, 'GET', '/api/state');
          assert.equal(after.body.alerts.email.configured, true, 'the working block is kept');
        } finally {
          await mail.stop();
        }
      } finally {
        await relay.close();
      }
    });

    test('--check names what is wrong with an email block', () => {
      const nodes = [{ id: 'a', name: 'a', kind: 'server', tier: 3 }];
      const block = { host: 'smtp.lab.test', from: 'netwatch@lab.test', to: ['ops@lab.test'] };
      const env = { NETWATCH_SMTP_PASSWORD: '' };

      const userOnly = runCli(nodes, '--check', { alerts: { email: { ...block, user: 'netwatch' } } }, env);
      assert.equal(userOnly.status, 1, userOnly.stdout);
      assert.match(userOnly.stderr, /NETWATCH_SMTP_PASSWORD is empty/);

      const inFile = runCli(nodes, '--check', { alerts: { email: { ...block, password: 'hunter2' } } }, env);
      assert.equal(inFile.status, 1, inFile.stdout);
      assert.match(inFile.stderr, /never read/);
    });

    test('404 for an unknown API path', async () => {
      refused(await api(server, 'GET', '/api/nope'), 404, 'Not found');
    });

    test('405 for a write to a static path', async () => {
      refused(await api(server, 'DELETE', '/index.html'), 405, 'Method not allowed');
    });

    test('uses a scratch config and never writes the checked-in one', async () => {
      assert.ok(server.configPath.startsWith(os.tmpdir()), server.configPath);
      assert.notEqual(server.configPath, REAL_CONFIG);
      assert.ok(server.readConfigText().includes('"title": "Scratch"'));
      assert.equal(realConfigHash(), REAL_CONFIG_HASH);
      await api(server, 'POST', '/api/nodes', { name: 'temp-sw', kind: 'switch', parent: 'sw' });
      await api(server, 'PATCH', '/api/nodes/temp-sw', { name: 'temp-sw-2' });
      await api(server, 'DELETE', '/api/nodes/temp-sw?mode=subtree');
      assert.equal(realConfigHash(), REAL_CONFIG_HASH);
      assert.ok(server.readConfigText().includes('temp-sw-2') === false);
    });
  });

  describe('mutation guard', () => {
    // Every guard test posts the same node change; only the headers differ.
    const change = (headers) =>
      fetch(`${server.base}/api/nodes`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'guard-sw', kind: 'switch' }),
      });

    test('refuses a change that is not JSON', async () => {
      const res = await change({ 'content-type': 'text/plain' });
      assert.equal(res.status, 415);
      assert.equal((await res.json()).error, 'Mutations require content-type: application/json');
    });

    test('refuses a change carrying another origin', async () => {
      const res = await change({ 'content-type': 'application/json', origin: 'http://evil.example' });
      assert.equal(res.status, 403);
      assert.equal((await res.json()).error, 'Cross-origin changes are not allowed');
    });

    test('accepts the dashboard posting to its own origin', async () => {
      const res = await change({ 'content-type': 'application/json', origin: server.base });
      assert.equal(res.status, 201, await res.text());
    });

    test('accepts a proxied dashboard whose Host was rewritten under it', async () => {
      // nginx's proxy_pass — and the preview in front of this chat — send their own Host, so an
      // Origin that matches what the browser typed cannot match it. The browser still says where
      // the request came from, and no script can forge that.
      const res = await change({
        'content-type': 'application/json',
        origin: 'https://netwatch.example',
        'sec-fetch-site': 'same-origin',
      });
      assert.equal(res.status, 201, await res.text());
    });

    test('refuses a cross-site request even when its Origin looks harmless', async () => {
      const res = await change({
        'content-type': 'application/json',
        origin: server.base,
        'sec-fetch-site': 'cross-site',
      });
      assert.equal(res.status, 403);
      assert.equal((await res.json()).error, 'Cross-origin changes are not allowed');
    });

    test('accepts an Origin the proxy forwarded a host for', async () => {
      const res = await change({
        'content-type': 'application/json',
        origin: 'https://netwatch.example',
        'x-forwarded-host': 'netwatch.example',
      });
      assert.equal(res.status, 201, await res.text());
    });
  });

  describe('what it says about itself', () => {
    test('serves the same numbers as Prometheus text', async () => {
      const res = await fetch(`${server.base}/metrics`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /text\/plain/);

      // The first scrape can land before the first demo check has finished, and a host that has
      // not answered yet carries no latency.
      let text = await res.text();
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !/netwatch_up\{id="nas-01",host="nas-01"\} 1/.test(text)) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        text = await (await fetch(`${server.base}/metrics`)).text();
      }

      assert.match(text, /^# TYPE netwatch_up gauge$/m);
      assert.match(text, /netwatch_up\{id="nas-01",host="nas-01"\} 1/);
      assert.match(text, /netwatch_latency_ms\{id="nas-01",host="nas-01"\}/);
      assert.match(text, /netwatch_uptime_24h_ratio\{id="nas-01"/);
      assert.match(text, /netwatch_uptime_7d_ratio\{id="nas-01"/);
      assert.match(text, /netwatch_uptime_30d_ratio\{id="nas-01"/);
      assert.match(text, /netwatch_last_check_timestamp_seconds \d+/);
      assert.match(text, /netwatch_build_info\{version="[^"]+"\} 1/);
      // Delivery health travels with the numbers: a queue that is filling and a journal that is
      // not reaching the disk are what a scraper would otherwise report as a healthy monitor.
      assert.match(text, /^# TYPE netwatch_alerts_queued gauge$/m);
      assert.match(text, /netwatch_alerts_queued \d+/);
      assert.match(text, /netwatch_alerts_dropped_total \d+/);
      assert.match(text, /netwatch_alerts_last_delivery_timestamp_seconds \d+/);
      assert.match(text, /netwatch_journal_last_saved_timestamp_seconds \d+/);
    });

    // Reads are open by design, so the port being reachable from the whole LAN is worth saying
    // out loud rather than leaving to the README.
    test('names a port that serves the LAN without a token', async () => {
      const open = await startServer(baseNodes(), { HOST: '0.0.0.0' });
      try {
        const state = await api(open, 'GET', '/api/state');
        assert.equal(state.body.openToLan, true);
        assert.match(open.log(), /needs no token/);
      } finally {
        await open.stop();
      }
    });

    test('does not call a loopback-only process exposed', async () => {
      const state = await api(server, 'GET', '/api/state');
      assert.equal(state.body.openToLan, false);
      assert.doesNotMatch(server.log(), /needs no token/);
    });
  });
});

// A dashboard edit is a file write, so the file it replaced is kept and the way back is a button.
describe('config history', () => {
  test('keeps the version it replaced, lists it, and restores it', async () => {
    const server = await startServer(baseNodes(), {}, { alerts: { quietMs: 61000 } });
    try {
      const before = fs.statSync(server.configPath).mode & 0o777;
      const saved = await api(server, 'POST', '/api/alerts', { quietMs: 5000 });
      assert.equal(saved.status, 200);
      assert.equal(server.readConfig().alerts.quietMs, 5000);

      const listed = await api(server, 'GET', '/api/config/history');
      assert.equal(listed.status, 200);
      assert.equal(listed.body.versions.length, 1);
      const [version] = listed.body.versions;
      assert.equal(version.nodes, 5);
      assert.equal(version.title, 'Scratch');
      assert.equal(version.mode, 'demo');
      assert.equal(version.bytes > 0, true);

      const restored = await api(server, 'POST', '/api/config/restore', { name: version.name });
      assert.equal(restored.status, 200, JSON.stringify(restored.body));
      assert.equal(restored.body.restored, version.name);
      assert.equal(server.readConfig().alerts.quietMs, 61000);
      assert.equal(
        restored.body.state.alerts.quietMs,
        61000,
        'the running monitor adopted the restored file',
      );
      // The restore kept the file it replaced, so undoing it is the same button again.
      assert.equal((await api(server, 'GET', '/api/config/history')).body.versions.length, 2);
      // A restore is a save too: the file keeps the mode the operator gave it.
      assert.equal(fs.statSync(server.configPath).mode & 0o777, before);
    } finally {
      await server.stop();
    }
  });

  test('refuses a name it did not write, and a copy that no longer passes the checks', async () => {
    const server = await startServer();
    try {
      assert.equal(
        (await api(server, 'POST', '/api/config/restore', { name: '../network.json' })).status,
        400,
      );
      assert.equal(
        (await api(server, 'POST', '/api/config/restore', { name: 'network.json' })).status,
        400,
      );
      assert.equal(
        (await api(server, 'POST', '/api/config/restore', { name: '2026-12-03T21-30-00-000Z-000.json' })).status,
        404,
      );

      const dir = path.join(server.dir, 'netwatch-history');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, '2026-12-03T21-30-01-000Z-000.json'),
        '{"nodes": "not an array"}\n',
      );
      const bad = await api(server, 'POST', '/api/config/restore', {
        name: '2026-12-03T21-30-01-000Z-000.json',
      });
      assert.equal(bad.status, 422);
      assert.match(bad.body.problems.join('; '), /"nodes" must be an array/);
      assert.equal(server.readConfig().nodes.length, 5, 'the config in use is untouched');
    } finally {
      await server.stop();
    }
  });

  test('keeps ten versions and lets the older ones go', async () => {
    const server = await startServer();
    try {
      for (let n = 1; n <= 12; n += 1) {
        assert.equal((await api(server, 'POST', '/api/alerts', { quietMs: 1000 * n })).status, 200);
      }

      const listed = await api(server, 'GET', '/api/config/history');
      assert.equal(listed.body.versions.length, 10);
      // The newest save is still the one the list must not have lost.
      assert.equal(server.readConfig().alerts.quietMs, 12000);
      assert.equal(listed.body.versions[0].mode, 'demo');
    } finally {
      await server.stop();
    }
  });
});

describe('external heartbeat', () => {
  test('sets, keeps and clears the heartbeat without handing its URL back', async () => {
    const beat = await heartbeatReceiver();
    const live = await startServer();
    try {
      const url = `${beat.url}?token=beat-secret`;
      const saved = await api(live, 'POST', '/api/alerts', { heartbeat: { url, everyMs: 60000 } });
      assert.equal(saved.status, 200, saved.text);
      assert.equal(saved.body.heartbeat.configured, true);
      assert.equal(saved.body.heartbeat.locked, false);
      assert.equal(saved.body.heartbeat.everyMs, 60000);
      assert.equal(saved.text.includes('beat-secret'), false, 'the heartbeat URL never comes back');
      assert.equal(live.readConfig().heartbeat.url, url);

      await waitFor(() => beat.requests.length >= 1, live.log);
      assert.equal(beat.requests[0].method, 'GET');
      assert.equal(beat.requests[0].url, '/ping?token=beat-secret');
      await waitFor(async () => {
        const state = await api(live, 'GET', '/api/state');
        return state.body.heartbeat.lastSentAt > 0;
      }, live.log);
      const state = await api(live, 'GET', '/api/state');
      assert.equal(state.body.heartbeat.lastError, null);
      assert.equal(state.body.heartbeat.failures, 0);
      assert.equal(JSON.stringify(state.body).includes('beat-secret'), false);

      // Saving only the interval keeps the write-only URL.
      const kept = await api(live, 'POST', '/api/alerts', { heartbeat: { everyMs: 120000 } });
      assert.equal(kept.status, 200, kept.text);
      assert.equal(live.readConfig().heartbeat.url, url);
      assert.equal(live.readConfig().heartbeat.everyMs, 120000);

      refused(
        await api(live, 'POST', '/api/alerts', { heartbeat: { url: 'ftp://example.invalid/ping', everyMs: 60000 } }),
        400,
        'Heartbeat URL must be an http or https URL',
      );
      refused(
        await api(live, 'POST', '/api/alerts', { heartbeat: { everyMs: 1000 } }),
        400,
        `Heartbeat interval must be a whole number of milliseconds from ${MIN_EVERY_MS} to ${MAX_EVERY_MS}`,
      );
      refused(
        await api(live, 'POST', '/api/alerts', { heartbeat: 'bad' }),
        400,
        'Heartbeat must be an object with url and everyMs, or null to turn it off',
      );
      assert.equal(live.readConfig().heartbeat.url, url, 'a refused save leaves the heartbeat alone');

      const off = await api(live, 'POST', '/api/alerts', { heartbeat: null });
      assert.equal(off.status, 200, off.text);
      assert.equal(off.body.heartbeat.configured, false);
      assert.equal('heartbeat' in live.readConfig(), false);
    } finally {
      await live.stop();
      await beat.close();
    }
  });

  test('NETWATCH_HEARTBEAT supplies the URL and locks it while the interval stays editable', async () => {
    const beat = await heartbeatReceiver();
    const live = await startServer(baseNodes(), { NETWATCH_HEARTBEAT: `${beat.url}?token=env-secret` }, {});
    try {
      await waitFor(() => beat.requests.length >= 1, live.log);
      assert.equal(beat.requests[0].url, '/ping?token=env-secret');

      const state = await api(live, 'GET', '/api/state');
      assert.equal(state.body.heartbeat.configured, true);
      assert.equal(state.body.heartbeat.locked, true);
      assert.equal(state.body.heartbeat.everyMs, 300000);
      assert.equal(JSON.stringify(state.body).includes('env-secret'), false);

      const lockMessage =
        'NETWATCH_HEARTBEAT is set for this process — change it where it is set instead';
      refused(
        await api(live, 'POST', '/api/alerts', { heartbeat: { url: 'http://127.0.0.1:9/other', everyMs: 60000 } }),
        409,
        lockMessage,
      );
      refused(await api(live, 'POST', '/api/alerts', { heartbeat: null }), 409, lockMessage);

      const interval = await api(live, 'POST', '/api/alerts', { heartbeat: { everyMs: 60000 } });
      assert.equal(interval.status, 200, interval.text);
      assert.equal(interval.body.heartbeat.configured, true);
      assert.equal(interval.body.heartbeat.locked, true);
      assert.equal(interval.body.heartbeat.everyMs, 60000);
      assert.deepEqual(live.readConfig().heartbeat, { everyMs: 60000 });
      await waitFor(() => beat.requests.length >= 2, live.log);
    } finally {
      await live.stop();
      await beat.close();
    }
  });

  test('reports a failing heartbeat and clears the error after a later success', async () => {
    const beat = await heartbeatReceiver((attempt) => (attempt === 1 ? 503 : 200));
    const live = await startServer(baseNodes(), {}, { heartbeat: { url: beat.url, everyMs: 60000 } });
    try {
      await waitFor(async () => {
        const state = await api(live, 'GET', '/api/state');
        return state.body.heartbeat.lastError;
      }, live.log);
      const failed = await api(live, 'GET', '/api/state');
      assert.equal(failed.body.heartbeat.failures, 1);
      assert.equal(failed.body.heartbeat.lastError, 'HTTP 503');
      assert.ok(failed.body.heartbeat.lastErrorAt > 0);

      // Changing the interval restarts the timer, sending the next heartbeat at once.
      const saved = await api(live, 'POST', '/api/alerts', { heartbeat: { everyMs: 120000 } });
      assert.equal(saved.status, 200, saved.text);
      await waitFor(async () => {
        const state = await api(live, 'GET', '/api/state');
        return state.body.heartbeat.lastSentAt > 0;
      }, live.log);
      const recovered = await api(live, 'GET', '/api/state');
      assert.equal(recovered.body.heartbeat.lastError, null);
      assert.equal(recovered.body.heartbeat.lastErrorAt, null);
      assert.equal(recovered.body.heartbeat.failures, 0);
    } finally {
      await live.stop();
      await beat.close();
    }
  });

  test('reload adopts a heartbeat added by hand', async () => {
    const beat = await heartbeatReceiver();
    const live = await startServer();
    try {
      const edited = live.readConfig();
      edited.heartbeat = { url: beat.url, everyMs: 90000 };
      fs.writeFileSync(live.configPath, `${JSON.stringify(edited, null, 2)}\n`);
      live.child.kill('SIGHUP');
      await waitFor(async () => {
        const state = await api(live, 'GET', '/api/state');
        return state.body.heartbeat.configured;
      }, live.log);
      const state = await api(live, 'GET', '/api/state');
      assert.equal(state.body.heartbeat.everyMs, 90000);
      assert.ok(
        state.body.events.some((event) => event.message.includes('heartbeat')),
        'the reload report names the adopted heartbeat',
      );
      await waitFor(() => beat.requests.length >= 1, live.log);
    } finally {
      await live.stop();
      await beat.close();
    }
  });
});
