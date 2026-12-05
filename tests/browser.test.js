'use strict';

// Nothing else here loads the dashboard: tests/dashboard.test.js reads app.js and index.html as
// text, so a script that compiles and then throws on its first frame is green there. This starts a
// server on a demo config and loads the page in Chromium — the diagram has to be drawn, a state
// frame has to arrive over the stream, the zoom pill has to resize the drawing and keep its size
// across a reload, a host added through the dialog has to be drawn and saved, a muted host has to
// say so, a version from history has to come back, and nothing may reach the console as an error.
//
// It runs only when asked, because a browser is not something netwatch installs:
//
//   npm i --no-save playwright && npx playwright install chromium
//   NETWATCH_BROWSER=required node --test tests/browser.test.js
//
// CI asks, and there a missing Playwright fails the job instead of skipping it.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');

const { startServer } = require('./harness');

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
// What the harness writes as the server's network.json, and the only config the page is loaded
// against: demo mode, and a poll faster than the page's own 5 s so a row settles inside the test.
const CONFIG = { title: 'Browser smoke', mode: 'demo', pollMs: 250, timeoutMs: 100, nodes: NODES };

// The server writes the config before it answers, but reading the file is the only way to see a
// save that the page could be lying about, so it is polled rather than assumed to be instant.
async function configSoon(file, wanted) {
  for (let i = 0; i < 50; i += 1) {
    if (wanted(fs.readFileSync(file, 'utf8'))) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

test(
  'the dashboard loads, draws and zooms the topology, adds and mutes a host, restores a version and logs no errors',
  { skip: REQUESTED ? false : 'set NETWATCH_BROWSER=required to run the browser suite' },
  async () => {
    if (!playwright) {
      throw new Error(
        'NETWATCH_BROWSER=required, but playwright is not installed: ' +
          'npm i --no-save playwright && npx playwright install chromium',
      );
    }

    const server = await startServer({ prefix: 'netwatch-browser-', config: CONFIG });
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

      // Never drawn smaller than its own size: the card's rendered width has to be at least the
      // width it was built at, whatever the panel is, because a panel too small for the drawing
      // scrolls instead of shrinking it. It may be larger, since a panel with room to spare grows
      // the whole drawing.
      const card = await page.$eval('#diagram .card', (rect) => ({
        built: Number(rect.getAttribute('width')),
        drawn: rect.getBoundingClientRect().width,
      }));
      assert.ok(
        card.drawn >= card.built,
        `the diagram was scaled down to fit its panel (${card.drawn}px card, built ${card.built}px)`,
      );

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

      // The zoom pill is the one control whose whole effect is in the layout: a step has to resize
      // the drawn SVG, the label has to double as a reset, and the size an operator picked is kept
      // for the tab so a reload lands on it instead of snapping back to the panel's own size.
      const zoomLabel = async () => (await page.textContent('#zoom-level')).trim();
      const drawnWidth = () => page.$eval('#diagram', (svg) => Number(svg.getAttribute('width')));
      // A frame can rebuild the drawing after the first paint, so a size is only compared once it
      // has held still: the page's own layout is what a reload has to reproduce. What the panel
      // measured at that point is worth a line in the log, because a drawing that moved cannot be
      // seen from here.
      const settle = async () => {
        let width = 0;
        let held = 0;
        for (let i = 0; i < 60 && held < 2; i += 1) {
          const seen = await drawnWidth();
          held = seen === width ? held + 1 : 0;
          width = seen;
          if (held < 2) await page.waitForTimeout(150);
        }
        const panel = await page.evaluate((drawn) => {
          const h = (selector) => {
            const el = document.querySelector(selector);
            return el ? Math.round(el.getBoundingClientRect().height) : -1;
          };
          const box = window.panelBox();
          return (
            `drawing ${drawn}px, panel ${box.width}x${box.height}, ` +
            `topbar ${h('.topbar')}, main ${h('main')}, diagram ${h('.diagram-panel')}, ` +
            `head ${h('.diagram-panel .panel-head')}, wrap ${h('.diagram-wrap')}, ` +
            `side ${h('.side')}, hosts ${h('.hosts-panel')}, infra ${h('.infra-panel')}, ` +
            `events ${h('.events-panel')}, ` +
            `${document.querySelectorAll('#chips .chip').length} chips, ` +
            `${document.querySelectorAll('#hosts .host-row').length} host rows, ` +
            `${document.querySelectorAll('#infra > *').length} infra rows, ` +
            `${document.querySelectorAll('#events li').length} events`
          );
        }, width);
        console.log(`# ${panel}`);
        return width;
      };
      assert.equal(
        await zoomLabel(),
        '100%',
        'the pill does not start at the size the panel gives the drawing',
      );
      const first100 = await drawnWidth();
      const at100 = await settle();
      console.log(`# first draw at 100%: ${first100}px`);
      assert.ok(at100 > 0, 'the drawing never got a size to zoom');

      await page.click('#zoom-in');
      await page.waitForFunction(
        () => document.querySelector('#zoom-level').textContent.trim() === '150%',
        null,
        { timeout: 10000 },
      );
      const at150 = await drawnWidth();
      // Half again, up to the rounding of two sizes the page sets separately.
      assert.ok(
        Math.abs(at150 - at100 * 1.5) <= 2,
        `one step up did not draw the diagram half again as wide (${at100}px at 100%, ${at150}px at 150%)`,
      );

      // The label is the reset, so it has to put the drawing back exactly where it started.
      await page.click('#zoom-level');
      await page.waitForFunction(
        () => document.querySelector('#zoom-level').textContent.trim() === '100%',
        null,
        { timeout: 10000 },
      );
      assert.equal(await drawnWidth(), at100, 'the reset did not give the drawing its own size back');

      // A plain reload has to land on the same drawing size: the panel is measured from the page it
      // is part of, with the rest of that page already rendered and the drawing itself out of the
      // wrap, so the size cannot depend on what was there before the reload or on what is still
      // missing after it.
      await page.reload({ waitUntil: 'load' });
      await page.waitForSelector('#diagram .node-name', { timeout: 15000 });
      assert.equal(await zoomLabel(), '100%', 'the reload changed the zoom by itself');
      const reloaded100 = await settle();
      assert.ok(
        Math.abs(reloaded100 - at100) <= 1,
        `the reload drew the topology at ${reloaded100}px where it was ${at100}px`,
      );

      // And the size picked is still applied over it, at that same size.
      await page.click('#zoom-in');
      await page.waitForFunction(
        () => document.querySelector('#zoom-level').textContent.trim() === '150%',
        null,
        { timeout: 10000 },
      );
      const zoomed = await settle();
      await page.reload({ waitUntil: 'load' });
      await page.waitForSelector('#diagram .node-name', { timeout: 15000 });
      assert.equal(await zoomLabel(), '150%', 'the reload forgot the zoom that was picked');
      const reloaded150 = await settle();
      assert.ok(
        Math.abs(reloaded150 - zoomed) <= 1,
        `the reload drew the zoomed topology at ${reloaded150}px where it was ${zoomed}px`,
      );

      // Left at its own size, so whatever runs after this sees the page the way it loaded.
      await page.click('#zoom-level');
      await page.waitForFunction(
        () => document.querySelector('#zoom-level').textContent.trim() === '100%',
        null,
        { timeout: 10000 },
      );

      // Anything logged after that first frame counts too, so the console is read last.
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.deepEqual(errors, [], `console errors:\n${errors.join('\n')}`);
    } finally {
      // The steps below run whatever the one before them did: a close that throws is the same
      // failure the browser is started inside this try for — it must not leave the server running
      // and hold the runner open until the job's timeout.
      try {
        if (browser) await browser.close();
      } finally {
        await server.stop();
        // A write that lands between the last file being removed and the directory itself still
        // answers ENOTEMPTY, so the retries are part of the removal rather than a re-test.
        fs.rmSync(server.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  },
);
