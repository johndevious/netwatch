'use strict';

// Nothing else here loads the dashboard: tests/dashboard.test.js reads app.js and index.html as
// text, so a script that compiles and then throws on its first frame is green there. This starts a
// server on a demo config and loads the page in Chromium — the diagram has to be drawn, a state
// frame has to arrive over the stream, a host added through the dialog has to be drawn and saved,
// a muted host has to say so, a version from history has to come back, and nothing may reach the
// console as an error.
//
// It runs only when asked, because a browser is not something netwatch installs:
//
//   npm i --no-save playwright && npx playwright install chromium
//   NETWATCH_BROWSER=required node --test tests/browser.test.js
//
// CI asks, and there a missing Playwright fails the job instead of skipping it.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = path.join(__dirname, '..');
const REQUESTED = process.env.NETWATCH_BROWSER === 'required';

let playwright = null;
try {
  playwright = require('playwright');
} catch {
  // optional, and the skip below is what says so
}

// Demo mode simulates every check, so no address here is ever contacted. Two monitored hosts and
// the tree above them give the diagram and the host list something to draw.
const NODES = [
  { id: 'wan', name: 'edge-wan', kind: 'cloud', tier: 0 },
  { id: 'sw', name: 'core-sw', kind: 'switch', tier: 1, parent: 'wan' },
  {
    id: 'nas',
    name: 'nas-01',
    kind: 'storage',
    tier: 2,
    parent: 'sw',
    check: { type: 'ping', host: '192.168.1.20' },
  },
  {
    id: 'db',
    name: 'db-01',
    kind: 'server',
    tier: 2,
    parent: 'sw',
    check: { type: 'tcp', host: '192.168.1.30', port: 5432 },
  },
];
const NAMES = NODES.map((node) => node.name).sort();
const MONITORED = NODES.filter((node) => node.check).length;

// The server writes the config before it answers, but reading the file is the only way to see a
// save that the page could be lying about, so it is polled rather than assumed to be instant.
async function configSoon(file, wanted) {
  for (let i = 0; i < 50; i += 1) {
    if (wanted(fs.readFileSync(file, 'utf8'))) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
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

// Its own config and journal in a temp directory, on a port nobody else holds: network.json is
// never read by the server under test and never written by it.
async function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netwatch-browser-'));
  const configPath = path.join(dir, 'network.json');
  const journalPath = path.join(dir, 'journal.json');
  fs.writeFileSync(
    configPath,
    `${JSON.stringify(
      { title: 'Browser smoke', mode: 'demo', pollMs: 250, timeoutMs: 100, nodes: NODES },
      null,
      2,
    )}\n`,
  );

  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      CONFIG: configPath,
      JOURNAL: journalPath,
      MODE: 'demo',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/state`);
      if (res.ok) {
        return {
          base,
          dir,
          // The file the page's own saves go to, so "saved" can be asserted on disk rather than
          // in the page that claims it.
          configPath,
          // Resolves once the process is gone, not when the signal is sent: it writes its
          // journal on the way out, and removing the directory under a live writer leaves it
          // non-empty.
          stop: () =>
            new Promise((resolve) => {
              if (child.exitCode !== null || child.signalCode !== null) return resolve();
              child.once('close', resolve);
              child.kill('SIGTERM');
            }),
        };
      }
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  child.kill('SIGKILL');
  throw new Error(`the server never answered /api/state:\n${output}`);
}

test(
  'the dashboard loads, draws the topology, adds and mutes a host, restores a version and logs no errors',
  { skip: REQUESTED ? false : 'set NETWATCH_BROWSER=required to run the browser suite' },
  async () => {
    if (!playwright) {
      throw new Error(
        'NETWATCH_BROWSER=required, but playwright is not installed: ' +
          'npm i --no-save playwright && npx playwright install chromium',
      );
    }

    const server = await startServer();
    // Inside the try: a browser that will not launch has to fail the test, not leave the server it
    // started running and hold the runner open until the job's timeout.
    let browser;
    try {
      browser = await playwright.chromium.launch({
        // Chromium's own sandbox refuses to start as root, which is how a container often runs.
        args: process.getuid?.() === 0 ? ['--no-sandbox'] : [],
      });
      const page = await browser.newPage();
      // A page that throws after load is the failure a text-only check cannot see, so both kinds
      // of console noise are collected: messages the page logs as errors, and uncaught exceptions.
      const errors = [];
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
      });
      page.on('pageerror', (error) => errors.push(`${error.name}: ${error.message}`));

      await page.goto(`${server.base}/`, { waitUntil: 'load' });

      // The diagram is built from the state, so the cards appear when the page's own /api/state
      // call lands. Reading them all and comparing names is what proves the drawing, not the DOM.
      await page.waitForSelector('#diagram .node-name', { timeout: 15000 });
      const drawn = await page.$$eval('#diagram .node-name', (names) =>
        names.map((name) => name.textContent.trim()).sort(),
      );
      assert.deepEqual(drawn, NAMES, 'the diagram did not draw every node');

      // Never drawn smaller than its own size: a card is at least 184 CSS px wide whatever the
      // panel is, because a panel too small for the drawing scrolls instead of shrinking it. It may
      // be larger, since a panel with room to spare grows the whole drawing.
      const cardWidth = await page.$eval(
        '#diagram .card',
        (card) => card.getBoundingClientRect().width,
      );
      assert.ok(cardWidth >= 184, `the diagram was scaled down to fit its panel (${cardWidth}px card)`);

      // The other half of the page: the monitored hosts, drawn from the same frame.
      await page.waitForSelector('#hosts .host-row', { timeout: 15000 });
      const listed = await page.$$eval('#hosts .host-row', (rows) => rows.length);
      assert.equal(listed, MONITORED, 'the host list does not match the monitored nodes');

      // A frame this test opened for itself: the page has already consumed one, so this fails only
      // if the stream itself has stopped sending.
      const raw = await page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const source = new EventSource('/api/stream');
            const timer = setTimeout(() => reject(new Error('no frame arrived in 10 s')), 10000);
            source.onmessage = (event) => {
              clearTimeout(timer);
              source.close();
              resolve(event.data);
            };
          }),
      );
      assert.equal(JSON.parse(raw).nodes.length, NODES.length, 'the frame is missing nodes');

      // The header clock is an em dash until the page applies a frame of its own.
      await page.waitForFunction(
        () => document.querySelector('#updated').textContent.trim() !== '\u2014',
        null,
        { timeout: 15000 },
      );

      // The dialogs are the half of the page only a browser can test: they turn form fields into
      // a request, and what the server made of it comes back as a redraw. This adds a host the way
      // an operator would, and the assertion is on the file the test owns, not on the page saying so.
      await page.click('#add-host');
      await page.waitForSelector('#add-dialog[open]', { timeout: 10000 });
      await page.fill('#add-form input[name="name"]', 'nas-02');
      await page.fill('#add-form input[name="address"]', '192.168.1.99');
      await page.fill('#add-form input[name="port"]', '22');
      await page.click('#add-form button[type="submit"]');
      // The count goes in as an argument: the callback runs in the page, where this file's
      // constants do not exist.
      await page.waitForFunction(
        (count) => document.querySelectorAll('#diagram .node-name').length === count,
        NODES.length + 1,
        { timeout: 15000 },
      );
      const drawnAfterAdd = await page.$$eval('#diagram .node-name', (names) =>
        names.map((name) => name.textContent.trim()),
      );
      assert.ok(drawnAfterAdd.includes('nas-02'), 'the host added through the dialog is not drawn');
      assert.equal(
        await page.$$eval('#hosts .host-row', (rows) => rows.length),
        MONITORED + 1,
        'the host added through the dialog is not in the monitored list',
      );
      assert.ok(
        await configSoon(server.configPath, (text) => text.includes('"nas-02"')),
        'the host added through the dialog never reached network.json',
      );

      // Muting is a write that changes what the row says about itself; the muted host is the one
      // that has to be marked, not simply the first row that happens to be on screen. Rows carry
      // the node id ('nas'), which is the name the mute route takes — not the display name.
      await page.click('#hosts .host-row[data-id="nas"] .host-mute');
      await page.waitForSelector('#hosts .host-row.is-muted', { timeout: 15000 });
      assert.deepEqual(
        await page.$$eval('#hosts .host-row.is-muted', (rows) => rows.map((row) => row.dataset.id)),
        ['nas'],
        'muting a host marked the wrong row',
      );
      assert.match(
        await page.textContent('#hosts .host-row[data-id="nas"] .host-mute'),
        /^muted /,
        'a muted host still reads as one that can be muted',
      );

      // Every save keeps the file it replaced, so the version from before the add is the four-node
      // topology. Restoring it asks for confirmation, which is part of the flow being tested.
      page.on('dialog', (dialog) => dialog.accept());
      await page.click('#config-history');
      await page.waitForSelector('#history-list li button', { timeout: 10000 });
      assert.ok(
        (await page.$$eval('#history-list li', (items) => items.length)) >= 1,
        'the save kept no version to restore',
      );
      await page.click('#history-list li button');
      await page.waitForFunction(
        (count) => document.querySelectorAll('#diagram .node-name').length === count,
        NODES.length,
        { timeout: 15000 },
      );
      assert.deepEqual(
        await page.$$eval('#diagram .node-name', (names) =>
          names.map((name) => name.textContent.trim()).sort(),
        ),
        NAMES,
        'the restore did not put the previous topology back',
      );
      assert.ok(
        await configSoon(server.configPath, (text) => !text.includes('"nas-02"')),
        'the restored network.json still names the host the save added',
      );

      // Anything logged after that first frame counts too, so the console is read last.
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.deepEqual(errors, [], `console errors:\n${errors.join('\n')}`);
    } finally {
      if (browser) await browser.close();
      await server.stop();
      // A write that lands between the last file being removed and the directory itself still
      // answers ENOTEMPTY, so the retries are part of the removal rather than a re-test.
      fs.rmSync(server.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  },
);
