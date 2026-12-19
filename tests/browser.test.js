'use strict';

// Nothing else here loads the dashboard: tests/dashboard.test.js reads app.js and index.html as
// text, so a script that compiles and then throws on its first frame is green there. This starts a
// server on a demo config and loads the page in Chromium — the diagram has to be drawn, a state
// frame has to arrive over the stream, the zoom pill has to resize the drawing, keep the middle of
// the map in view at every step and keep its size across a reload, a card's click has to reach its
// row in the list, a host added through the dialog has to be drawn and saved, a muted host has to
// say so, a host's 30-day history dialog has to show its figures and slow hours, worst-first
// sorting has to reorder the list, a version from history has to come back, a page that loses the server has to
// admit it and come back from its own Retry, and nothing may reach the console as an error.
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

const { startServer, launchChromium } = require('./harness');
const { ber, unsignedBytes, fakeAgent, nextInTable, closeAgents } = require('./fake-snmp');

const REQUESTED = process.env.NETWATCH_BROWSER === 'required';

let playwright = null;
try {
  playwright = require('playwright');
} catch {
  // optional, and the skip below is what says so
}

// Demo mode simulates every check, so no address here is ever contacted. Eight monitored hosts and
// the tree above them give the diagram and the host list something to draw — enough rows that the
// list is a scroller, which is what a card's click has to bring a row into.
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
    id: 'ups',
    name: 'ups-01',
    kind: 'server',
    tier: 2,
    parent: 'sw',
    // An SNMP check in demo mode: its card hover has to name the device the way an agent does.
    check: {
      type: 'snmp',
      host: '192.168.1.21',
      demo: { sysName: 'ups-01.lab', sysDescr: 'APC Web/SNMP Management Card' },
    },
  },
  {
    id: 'db',
    name: 'db-01',
    kind: 'server',
    tier: 2,
    parent: 'sw',
    // Down for the whole of the demo's 120-second cycle. The jump to the first offline host needs a
    // host that is reliably down, and a simulated outage is the only way demo mode can have one.
    check: { type: 'tcp', host: '192.168.1.30', port: 5432, demo: { outage: 120 } },
  },
  {
    id: 'web',
    name: 'web-01',
    kind: 'server',
    tier: 2,
    parent: 'sw',
    check: { type: 'tcp', host: '192.168.1.40', port: 80 },
  },
  {
    id: 'tls',
    name: 'tls-01',
    kind: 'server',
    tier: 2,
    parent: 'sw',
    // Answering, with a certificate three days from expiry: amber for a reason the card has to
    // name. The simulated certificate never expires, so the card keeps that reason.
    check: { type: 'http', url: 'https://192.168.1.50/', demo: { base: 3, tlsDaysLeft: 3 } },
  },
  {
    id: 'slow',
    name: 'slow-01',
    kind: 'server',
    tier: 2,
    parent: 'sw',
    // Answering on every poll, slower than its own threshold: the other way a card is amber, and it
    // has to say how long it has been that way.
    check: { type: 'tcp', host: '192.168.1.51', port: 8080, slowMs: 5, demo: { base: 20 } },
  },
  {
    id: 'cam',
    name: 'cam-01',
    kind: 'client',
    tier: 2,
    parent: 'sw',
    check: { type: 'ping', host: '192.168.1.41' },
  },
  {
    id: 'printer',
    name: 'printer-01',
    kind: 'client',
    tier: 2,
    parent: 'sw',
    check: { type: 'ping', host: '192.168.1.42' },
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
      browser = await launchChromium(playwright);
      const page = await browser.newPage();
      // The Walk result copies through the clipboard API on this page, which is loopback and so a
      // secure context; the test then reads it back to prove what was copied, not just that a
      // status line said so.
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      // A page that throws after load is the failure a text-only check cannot see, so both kinds
      // of console noise are collected: messages the page logs as errors, and uncaught exceptions.
      const errors = [];
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
      });
      page.on('pageerror', (error) => errors.push(`${error.name}: ${error.message}`));

      // A resize, or a host added, is picked up on the page's next frame, which lays the drawing out
      // again by replacing its layers. Sampling the layer element to see that happen loses the race:
      // if the frame lands between the sample and the wait, the sample is already the new layer, and
      // no later rebuild ever replaces it — so the wait runs out its timeout on a page that is
      // correct. The page notes the panel height its last rebuild was laid out against instead; a
      // wait forgets that note before the action, then waits for the height the action was for to be
      // noted. Installed before the document, because the test reloads.
      await page.addInitScript(() => {
        window.__rebuild = null;
        window.__frames = 0;
        new MutationObserver((records) => {
          for (const record of records) {
            if (record.target.id === 'diagram') {
              window.__rebuild = document.querySelector('.diagram-wrap').clientHeight;
            } else if (record.target.id === 'updated') {
              window.__frames += 1;
            }
          }
        }).observe(document, { childList: true, subtree: true });
      });
      const forgetRebuild = () =>
        page.evaluate(() => {
          window.__rebuild = null;
        });
      const rebuiltAt = (height) =>
        page.waitForFunction((want) => window.__rebuild === want, height, { timeout: 10000 });
      // Every frame rewrites the page's clock, so a frame is waited for by watching that text be
      // replaced rather than by sleeping for an interval long enough to hold one. The count is taken
      // first and only grows, so a frame that lands before the wait is set up is not missed.
      const nextFrame = async () => {
        const before = await page.evaluate(() => window.__frames);
        await page.waitForFunction((was) => window.__frames > was, before, { timeout: 10000 });
      };
      // The resize the sites below share: the panel takes the window's size at once, and the drawing is
      // laid out for it on the page's next frame. The panel height is checked against the one it had
      // before — different for a new size, the same for one the window is returning to — and the
      // rebuild is then waited for at the height the panel has now, so whatever reads the drawing next
      // reads the one this window gave it rather than the one it replaced.
      const resizedTo = async (size, was, { changed = true } = {}) => {
        await forgetRebuild();
        await page.setViewportSize(size);
        await page.waitForFunction(
          ({ was, changed }) => {
            const now = document.querySelector('.diagram-wrap').clientHeight;
            return changed ? now !== was : now === was;
          },
          { was, changed },
          { timeout: 10000 },
        );
        await rebuiltAt(await page.$eval('.diagram-wrap', (wrap) => wrap.clientHeight));
      };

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

      // Both checks below need the first checks to have run: nas-01 has an hourly bucket to show,
      // and db-01 is already offline so the two sort orders can differ.
      await page.waitForFunction(
        () => {
          if (!state) return false;
          const db = state.nodes.find((node) => node.id === 'db');
          const nas = state.nodes.find((node) => node.id === 'nas');
          return db && db.status === 'offline' && nas && nas.uptime30 != null;
        },
        null,
        { timeout: 15000 },
      );

      // The history action opens one host's stored hourly buckets: 30 local day rows, 24 cells per
      // day and the four uptime figures above them. Its own Close button closes it again.
      await page.click('#hosts .host-row[data-id="nas"] .host-history');
      await page.waitForSelector('#host-history-dialog[open]', { timeout: 10000 });
      await page.waitForSelector('#host-history-chart .history-hour', { timeout: 10000 });
      const hostHistory = await page.evaluate(() => ({
        title: document.querySelector('#host-history-title').textContent,
        stats: [...document.querySelectorAll('#host-history-stats div')].map((item) => ({
          label: item.querySelector('dt').textContent,
          value: item.querySelector('dd').textContent,
        })),
        days: document.querySelectorAll(
          '#host-history-chart .history-day:not(.history-day-head)',
        ).length,
        hours: document.querySelectorAll('#host-history-chart .history-hour').length,
        filled: [...document.querySelectorAll('#host-history-chart .history-hour:not(.hour-none)')].map(
          (cell) => cell.title,
        ),
      }));
      assert.equal(
        hostHistory.title,
        'nas-01 · last 30 days',
        'the history dialog names the wrong host',
      );
      assert.deepEqual(
        hostHistory.stats.map((entry) => entry.label),
        ['24h', '7d', '30d', 'Since start'],
        'the history figures are missing or out of order',
      );
      assert.ok(
        hostHistory.stats.every((entry) => /^\d+\.\d%$/.test(entry.value)),
        `a history figure is not a percentage: ${JSON.stringify(hostHistory.stats)}`,
      );
      assert.equal(hostHistory.days, 30, 'the history view does not show 30 days');
      assert.equal(hostHistory.hours, 720, 'the history view does not show 24 hours per day');
      assert.ok(hostHistory.filled.length > 0, 'the history view shows no checked hours');
      assert.ok(
        hostHistory.filled.every((title) => /% — \d+ checks?/.test(title)),
        `a checked hour says ${JSON.stringify(hostHistory.filled[0])}`,
      );
      await page.click('#host-history-dialog button[type="submit"]');
      await page.waitForFunction(() => !document.querySelector('#host-history-dialog').open, null, {
        timeout: 10000,
      });

      // slow-01 is always over its 5 ms slow threshold in demo mode, so its history has to mark a
      // slow hour and name the average latency and threshold in the cell's tooltip.
      await page.waitForFunction(
        () => {
          const slow = state && state.nodes.find((node) => node.id === 'slow');
          return slow && slow.uptime30 != null;
        },
        null,
        { timeout: 15000 },
      );
      await page.click('#hosts .host-row[data-id="slow"] .host-history');
      await page.waitForSelector('#host-history-chart .history-hour.hour-slow', {
        timeout: 10000,
      });
      assert.match(
        await page.getAttribute('#host-history-chart .history-hour.hour-slow', 'title'),
        /avg \d+\.\d ms \(slow, over 5 ms\)/,
        'a slow hour does not name its latency and threshold',
      );
      await page.click('#host-history-dialog button[type="submit"]');
      await page.waitForFunction(() => !document.querySelector('#host-history-dialog').open, null, {
        timeout: 10000,
      });

      // Worst-first order sorts by the lowest 30-day uptime, while status order puts the offline
      // host first regardless. The fake values make those two orders differ, with the stream closed
      // so no frame replaces them before the select has rendered both.
      const statusFirst = await page.evaluate(async () => {
        stream.close();
        const frame = await (await fetch('/api/state')).json();
        frame.nodes.find((node) => node.id === 'db').uptime30 = 100;
        frame.nodes.find((node) => node.id === 'web').uptime30 = 50;
        apply(frame);
        return [...document.querySelectorAll('#hosts .host-row')].map((row) => row.dataset.id);
      });
      assert.equal(statusFirst[0], 'db', 'status order does not start with the offline host');
      await page.selectOption('#host-sort', 'worst');
      const worstOrder = await page.$$eval('#hosts .host-row', (rows) =>
        rows.map((row) => row.dataset.id),
      );
      assert.deepEqual(
        worstOrder.slice(0, 2),
        ['web', 'db'],
        `worst-first order is ${worstOrder.join(', ')}`,
      );
      await page.selectOption('#host-sort', 'status');
      assert.equal(
        (await page.$$eval('#hosts .host-row', (rows) => rows.map((row) => row.dataset.id)))[0],
        'db',
        'switching back to status order did not put the offline host first again',
      );
      await page.evaluate(() => openStream());
      await nextFrame();

      // Each card has to say when its own check last ran, and a failed one has to say why:
      // "offline" alone reads the same whether the host fell over a second ago or the monitor
      // stopped watching it an hour ago. db-01 is down for the whole demo cycle, so it is the
      // card that has a reason to show; the others have an age.
      await page.waitForFunction(
        () => {
          const text = (id) => {
            const tag = document.querySelector(`#diagram .node[data-host="${id}"] .node-tag`);
            return tag ? tag.textContent.trim() : '';
          };
          return (
            /^failed \d+[smhd] ago$/.test(text('db')) &&
            /^(checked|failed) \d+[smhd] ago$/.test(text('web'))
          );
        },
        null,
        { timeout: 15000 },
      );
      const failedCard = await page.$eval('#diagram .node[data-host="db"]', (node) => ({
        tag: node.querySelector('.node-tag').textContent.trim(),
        sub: node.querySelector('.node-sub').textContent.trim(),
        title: node.querySelector('title').textContent,
      }));
      assert.equal(
        failedCard.sub,
        'no route to host (simulated)',
        `the failed card says ${JSON.stringify(failedCard.sub)} instead of why it failed`,
      );
      assert.match(
        failedCard.title,
        /192\.168\.1\.30/,
        'the failed card kept no address once its value line took the reason',
      );
      const ages = await page.$$eval('#diagram .node[data-host] .node-tag', (tags) =>
        tags.map((tag) => tag.textContent.trim()),
      );
      assert.ok(
        ages.some((text) => /^checked \d+[smhd] ago$/.test(text)),
        `no card says when its last check ran: ${ages.join(', ')}`,
      );

      // An SNMP card's hover names the device as the agent does, not only by its dashboard name.
      await page.waitForFunction(
        () => {
          const title = document.querySelector('#diagram .node[data-host="ups"] title');
          return (
            title &&
            title.textContent.includes('ups-01.lab') &&
            title.textContent.includes('APC Web/SNMP Management Card')
          );
        },
        null,
        { timeout: 15000 },
      );
      const snmpTitle = await page.$eval('#diagram .node[data-host="ups"] title', (title) => title.textContent);
      assert.match(
        snmpTitle,
        /Show ups-01 \(192\.168\.1\.21\) in the monitored list/,
        `the SNMP card hover says ${JSON.stringify(snmpTitle)}`,
      );

      // Extra OIDs arrive with the same metrics; each label gets a hover line of its own. A value
      // over its limit is why the card is amber, so the tag names it instead of claiming slow.
      const extraHover = await page.evaluate(async () => {
        const frame = await (await fetch('/api/state')).json();
        const node = frame.nodes.find((entry) => entry.id === 'ups');
        node.status = 'degraded';
        node.degradedSince = Date.now() - 60000;
        node.metrics = {
          ...node.metrics,
          extra: [
            { label: 'temp', value: '72', above: 70, over: true },
            { label: 'fan', value: null },
          ],
        };
        apply(frame);
        const card = document.querySelector('#diagram .node[data-host="ups"]');
        return {
          title: card.querySelector('title').textContent,
          tag: card.querySelector('.node-tag').textContent,
        };
      });
      assert.match(extraHover.title, /temp: 72 \(limit 70\)/);
      assert.match(extraHover.title, /fan: —/);
      assert.match(extraHover.tag, /temp over 70/);

      // Amber has two meanings and the colour alone does not tell them apart: a certificate close
      // to expiry, or a link slower than its check's threshold. Each card has to say which.
      await page.waitForFunction(
        () =>
          document.querySelector('#diagram .node[data-host="slow"].st-degraded') &&
          document.querySelector('#diagram .node[data-host="tls"].st-degraded'),
        null,
        { timeout: 15000 },
      );
      const tagOf = (id) =>
        page.$eval(`#diagram .node[data-host="${id}"] .node-tag`, (tag) => tag.textContent.trim());
      assert.match(
        await tagOf('slow'),
        /^slow \d+(?: min|[shd])$/,
        'the slow card does not say how long it has been slow',
      );
      assert.equal(
        await tagOf('tls'),
        'cert 3d left',
        'the card with an expiring certificate does not say why it is amber',
      );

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

      // Message bars float over the page instead of taking a row of their own, so they must not
      // cover anything an operator needs: the topology's own column, no button or field, and none
      // of the drawing. The header's Reload config posts and leaves its report up, so the page has
      // one bar the moment it answers.
      const notices = () =>
        page.evaluate(() => {
          const stack = document.querySelector('.notices');
          const box = stack.getBoundingClientRect();
          const column = document.querySelector('.diagram-panel').getBoundingClientRect();
          const over = (b) =>
            !(b.right <= box.left || b.left >= box.right || b.bottom <= box.top || b.top >= box.bottom);
          const covered = [];
          for (const el of document.querySelectorAll('button, select, input, a')) {
            const b = el.getBoundingClientRect();
            if (b.width && b.height && over(b)) covered.push(el.id || el.className || el.tagName);
          }
          const tops = [...document.querySelectorAll('#diagram .card')].map(
            (el) => el.getBoundingClientRect().top,
          );
          return {
            bars: [...document.querySelectorAll('.notices .notice')].filter(
              (el) => !el.hidden && el.offsetHeight,
            ).length,
            inColumn: box.left >= column.left - 1 && box.right <= column.right + 1,
            reached: Math.round(box.right),
            columnRight: Math.round(column.right),
            bottom: Math.round(box.bottom),
            firstCard: Math.round(Math.min(...tops)),
            scrolls: stack.scrollHeight - stack.clientHeight > 1,
            covered,
          };
        });
      // The bars may have the panel head and the drawing's own top padding, and nothing else: past
      // that the cap scrolls a stack rather than letting it reach the first card.
      const clearOfPage = (bar) => {
        assert.ok(
          bar.inColumn,
          `the message bars reach x=${bar.reached}, past the topology's column at ${bar.columnRight}`,
        );
        assert.deepEqual(bar.covered, [], `the message bars cover controls: ${bar.covered.join(', ')}`);
        assert.ok(
          bar.bottom <= bar.firstCard,
          `the message bars end at y=${bar.bottom}, over the drawing's first card at ${bar.firstCard}`,
        );
      };

      await page.click('#reload-config');
      await page.waitForSelector('#reload-msg:not([hidden])', { timeout: 10000 });
      let bars = await notices();
      assert.equal(bars.bars, 1, `the reload left ${bars.bars} message bars showing, not one`);
      clearOfPage(bars);

      // A rebuild replaces the whole drawing, so it is the other thing that can move a view an
      // operator has scrolled — and the poll that measures the panel runs either side of it. The
      // map is panned first, then the host is added under it, and the offset has to survive both.
      const panned = await page.evaluate(() => {
        const wrap = document.querySelector('.diagram-wrap');
        wrap.scrollTop = Math.min(200, wrap.scrollHeight - wrap.clientHeight);
        wrap.scrollLeft = Math.min(60, wrap.scrollWidth - wrap.clientWidth);
        return {
          top: wrap.scrollTop,
          left: wrap.scrollLeft,
          cap: document.querySelector('.notices').style.maxHeight,
        };
      });
      assert.ok(panned.top > 0, 'the drawing fits its panel, so a rebuild cannot be shown to keep a scroll');

      // The dialogs are the half of the page only a browser can test: they turn form fields into
      // a request, and what the server made of it comes back as a redraw. This adds a host the way
      // an operator would, and the assertion is on the file the test owns, not on the page saying so.
      await page.click('#add-host');
      await page.waitForSelector('#add-dialog[open]', { timeout: 10000 });
      await page.fill('#add-form input[name="name"]', 'nas-02');
      await page.fill('#add-form input[name="address"]', '192.168.1.99');
      await page.fill('#add-form input[name="port"]', '22');
      await page.fill('#add-form input[name="detail"]', 'Test server');
      await page.fill('#add-form input[name="downAfter"]', '3');
      await page.click('#add-form button[type="submit"]');
      // The count goes in as an argument: the callback runs in the page, where this file's
      // constants do not exist.
      await page.waitForFunction(
        (count) => document.querySelectorAll('#diagram .node-name').length === count,
        NODES.length + 1,
        { timeout: 15000 },
      );
      const rebuilt = await page.evaluate(() => {
        const wrap = document.querySelector('.diagram-wrap');
        return {
          top: wrap.scrollTop,
          left: wrap.scrollLeft,
          cap: document.querySelector('.notices').style.maxHeight,
        };
      });
      assert.ok(
        Math.abs(rebuilt.top - panned.top) <= 1 && Math.abs(rebuilt.left - panned.left) <= 1,
        `adding a host moved the scrolled diagram from ${panned.top},${panned.left} to ${rebuilt.top},${rebuilt.left}`,
      );
      // The strip the bars are allowed is the panel head and the pad above the drawing, measured
      // in the wrap's space. Taking it from the drawing's viewport top made it shrink by the pan
      // and the stack fell back to the 64px floor. Each bar is 30.5px, so a shorter cap shows.
      assert.equal(
        rebuilt.cap,
        panned.cap,
        `the strip the bars may use moved with the pan: ${panned.cap} before the rebuild, ${rebuilt.cap} after`,
      );

      // Back to the top of the map: the bar checks below are about where the bars sit over the
      // drawing at its origin, which a pan would only confuse.
      await page.evaluate(() => {
        const wrap = document.querySelector('.diagram-wrap');
        wrap.scrollTop = 0;
        wrap.scrollLeft = 0;
      });

      const drawnAfterAdd = await page.$$eval('#diagram .node-name', (names) =>
        names.map((name) => name.textContent.trim()),
      );
      assert.ok(drawnAfterAdd.includes('nas-02'), 'the host added through the dialog is not drawn');
      assert.equal(
        await page.$$eval('#hosts .host-row', (rows) => rows.length),
        MONITORED + 1,
        'the host added through the dialog is not in the monitored list',
      );

      // Two at once is the case that used to reach the drawing: the reload report is still up and
      // the host it just added says what it did for a few seconds. The pair is taller than the
      // strip it is allowed, so this is what proves the cap holds rather than one bar fitting —
      // and the map is still panned here, so it also proves the strip is measured without the
      // wrap's scroll: taken from the drawing's viewport top, the cap collapses with the pan.
      await page.waitForFunction(
        () => document.querySelectorAll('.notices .notice:not([hidden])').length === 2,
        null,
        { timeout: 10000 },
      );
      bars = await notices();
      assert.equal(bars.bars, 2, `the stacked case shows ${bars.bars} message bars, not two`);
      clearOfPage(bars);
      assert.equal(
        bars.scrolls,
        false,
        'the two bars do not both show: the stack is scrolling to reach the second',
      );

      assert.ok(
        await configSoon(server.configPath, (text) => text.includes('"nas-02"')),
        'the host added through the dialog never reached network.json',
      );
      const addedNode = JSON.parse(fs.readFileSync(server.configPath, 'utf8')).nodes.find(
        (node) => node.name === 'nas-02',
      );
      assert.equal(addedNode.detail, 'Test server', 'the add dialog dropped the note');
      assert.equal(addedNode.downAfter, 3, 'the add dialog dropped the down count');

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

      // The edit dialog opens filled from the host, and a save that only changes the note and
      // down count leaves the check running with its history. Clearing the count hands the host
      // back to the alert setting.
      await page.waitForFunction(
        () => {
          const node = state && state.nodes.find((entry) => entry.id === 'nas');
          return node && node.history.length > 0;
        },
        null,
        { timeout: 15000 },
      );
      await page.click('#hosts .host-row[data-id="nas"] .host-edit');
      await page.waitForSelector('#add-dialog[open]', { timeout: 10000 });
      const editFields = await page.evaluate(() => ({
        title: document.querySelector('#add-title').textContent,
        name: document.querySelector('#add-dialog input[name="name"]').value,
        address: document.querySelector('#add-dialog input[name="address"]').value,
        type: document.querySelector('#add-dialog select[name="type"]').value,
        downAfter: document.querySelector('#add-dialog input[name="downAfter"]').value,
      }));
      assert.deepEqual(editFields, {
        title: 'Edit nas-01',
        name: 'nas-01',
        address: '192.168.1.20',
        type: 'ping',
        downAfter: '2',
      });
      await page.fill('#add-form input[name="detail"]', 'Edited note');
      await page.fill('#add-form input[name="downAfter"]', '4');
      await page.click('#add-form button[type="submit"]');
      await page.waitForFunction(() => !document.querySelector('#add-dialog').open, null, {
        timeout: 15000,
      });
      assert.ok(
        await configSoon(server.configPath, (text) => text.includes('"Edited note"')),
        'the edited note never reached network.json',
      );
      const editedNode = JSON.parse(fs.readFileSync(server.configPath, 'utf8')).nodes.find(
        (node) => node.id === 'nas',
      );
      assert.equal(editedNode.detail, 'Edited note');
      assert.equal(editedNode.downAfter, 4);
      assert.equal(editedNode.check.type, 'ping');
      assert.equal(editedNode.check.host, '192.168.1.20');
      const afterEdit = await page.evaluate(() => {
        const node = state.nodes.find((entry) => entry.id === 'nas');
        return {
          history: node.history.length,
          restarted: (state.events || []).some((event) => event.message.startsWith('Now checking nas-01')),
        };
      });
      assert.ok(afterEdit.history > 0, 'editing the note and down count reset the host history');
      assert.equal(afterEdit.restarted, false, 'editing the note and down count restarted the check');

      await page.click('#hosts .host-row[data-id="nas"] .host-edit');
      await page.waitForSelector('#add-dialog[open]', { timeout: 10000 });
      await page.fill('#add-form input[name="detail"]', '');
      await page.fill('#add-form input[name="downAfter"]', '');
      await page.click('#add-form button[type="submit"]');
      await page.waitForFunction(() => !document.querySelector('#add-dialog').open, null, {
        timeout: 15000,
      });
      assert.ok(
        await configSoon(server.configPath, (text) => !text.includes('"downAfter"')),
        'clearing the down count left it in network.json',
      );
      const clearedNode = JSON.parse(fs.readFileSync(server.configPath, 'utf8')).nodes.find(
        (node) => node.id === 'nas',
      );
      assert.equal('downAfter' in clearedNode, false);
      assert.equal(clearedNode.detail, '');

      // An infrastructure row opens the same dialog with its kind and no check available.
      await page.click('#infra .infra-row[data-id="sw"] .host-edit');
      await page.waitForSelector('#add-dialog[open]', { timeout: 10000 });
      const infraFields = await page.evaluate(() => ({
        title: document.querySelector('#add-title').textContent,
        kind: document.querySelector('#add-dialog select[name="kind"]').value,
        type: document.querySelector('#add-dialog select[name="type"]').value,
        downAfterHidden: document.querySelector('#downafter-field').hidden,
      }));
      assert.deepEqual(infraFields, {
        title: 'Edit core-sw',
        kind: 'switch',
        type: '',
        downAfterHidden: true,
      });
      await page.click('#add-cancel');
      await page.waitForFunction(() => !document.querySelector('#add-dialog').open, null, {
        timeout: 15000,
      });

      // The drawing and the monitored list are two views of the same hosts. A card click has to land
      // on its row — in view, with the focus on the row's first control — and the row has to keep
      // that focus across the polls that rebuild it as its readings move.
      const selection = () =>
        page.evaluate(() => {
          const list = document.querySelector('#hosts');
          const active = document.activeElement;
          const row = active && active.closest ? active.closest('[data-id]') : null;
          const box = row && row.getBoundingClientRect();
          const area = list.getBoundingClientRect();
          return {
            id: row ? row.dataset.id : null,
            inView: Boolean(box && box.top >= area.top - 1 && box.bottom <= area.bottom + 1),
            first: Boolean(row && row.querySelector('button, select, input, a[href]') === active),
          };
        });

      // The list is put at its top first and the card clicked is the last row in it, so the row
      // starts out of view and the click has to scroll the list to it. The list has to be one that
      // scrolls at all: one that already fits would make "in view" true for the wrong reason, and a
      // click that did nothing would pass.
      const listBefore = await page.$eval('#hosts', (list) => {
        list.scrollTop = 0;
        return {
          top: list.scrollTop,
          max: list.scrollHeight - list.clientHeight,
          rows: list.querySelectorAll('[data-id]').length,
        };
      });
      assert.ok(
        listBefore.max > 0,
        `the host list fits its ${listBefore.rows} rows, so a click cannot be shown to bring one into view`,
      );
      assert.equal(
        await page.$eval('#hosts .host-row[data-id="web"]', (row) => {
          const area = document.querySelector('#hosts').getBoundingClientRect();
          const box = row.getBoundingClientRect();
          return box.top >= area.top - 1 && box.bottom <= area.bottom + 1;
        }),
        false,
        'the row the card is for was already in view at the top of the list, so the click had nothing to scroll',
      );
      await page.click('#diagram .node[data-host="web"]');
      const picked = await selection();
      const scrolledTo = await page.$eval('#hosts', (list) => list.scrollTop);
      assert.equal(picked.id, 'web', `the card went to ${picked.id || 'no row'}`);
      assert.ok(picked.inView, 'the row a card selected was not scrolled into view');
      assert.ok(picked.first, "the focus went somewhere other than the row's first control");
      assert.ok(
        scrolledTo > listBefore.top + 1,
        `the list was not scrolled to the row the card selected (${listBefore.top}px → ${scrolledTo}px)`,
      );

      // A row is rebuilt when a reading changes, which is every poll for a host that answers, so the
      // selection has to survive the frame that replaces it: the focus is put back on the new row.
      const webRow = await page.$('#hosts .host-row[data-id="web"]');
      await page.waitForFunction(
        (before) => document.querySelector('#hosts .host-row[data-id="web"]') !== before,
        webRow,
        { timeout: 10000 },
      );
      const rebuiltSelection = await selection();
      assert.equal(rebuiltSelection.id, 'web', 'the poll dropped the selected row');
      assert.ok(
        rebuiltSelection.first,
        'the rebuilt row did not give the focus back to its first control',
      );

      // The drawing is not a mouse-only picture: a card takes the focus and Enter opens the row a
      // click would have opened.
      await page.focus('#diagram .node[data-host="cam"]');
      const focusedCard = await page.evaluate(() => {
        const active = document.activeElement;
        return active ? active.getAttribute('data-host') : null;
      });
      assert.equal(focusedCard, 'cam', 'a card in the drawing cannot be reached with the keyboard');
      await page.keyboard.press('Enter');
      const typed = await selection();
      assert.equal(typed.id, 'cam', `Enter on a card went to ${typed.id || 'no row'}`);
      assert.ok(typed.first, "Enter on a card did not land on the row's first control");

      // Space is the other key a button answers to. The card has to act on it rather than let the
      // panel scroll, so the row that changes is the one the card is for.
      await page.focus('#diagram .node[data-host="web"]');
      await page.keyboard.press('Space');
      const spaced = await selection();
      assert.equal(spaced.id, 'web', `Space on a card went to ${spaced.id || 'no row'}`);
      assert.ok(spaced.first, "Space on a card did not land on the row's first control");

      // The edge is the ring, and it is drawn for a keyboard user: a script focus is not one, so the
      // card is reached with Tab, the way the keyboard reaches it.
      let tabbed = null;
      for (let i = 0; i < 60 && !tabbed; i += 1) {
        await page.keyboard.press('Tab');
        tabbed = await page.evaluate(() => {
          const active = document.activeElement;
          return active && active.matches('#diagram .node[data-host]')
            ? active.getAttribute('data-host')
            : null;
        });
      }
      assert.ok(tabbed, 'Tab never reached a card in the drawing');
      // The card's own edge and the group's outline in whatever mode is running, with the colour the
      // mode gives a highlighted thing so the outline can be told apart from one of ours.
      const cardRing = () =>
        page.evaluate((host) => {
          const node = document.querySelector(`#diagram .node[data-host="${host}"]`);
          const card = getComputedStyle(node.querySelector('.card'));
          const group = getComputedStyle(node);
          const probe = document.createElement('span');
          probe.style.color = 'Highlight';
          document.body.append(probe);
          const highlight = getComputedStyle(probe).color;
          probe.remove();
          return {
            stroke: card.stroke,
            width: Number.parseFloat(card.strokeWidth),
            outline: group.outlineStyle,
            offset: Number.parseFloat(group.outlineOffset),
            colour: group.outlineColor,
            highlight,
          };
        }, tabbed);
      // The edge eases into the accent over 0.2s, so the ring is read once it has landed there rather
      // than after a guess at how long the ease takes; a ring that never gets there fails here.
      await page.waitForFunction(
        (host) => {
          const node = document.querySelector(`#diagram .node[data-host="${host}"]`);
          return getComputedStyle(node.querySelector('.card')).stroke === 'rgb(45, 212, 191)';
        },
        tabbed,
        { timeout: 10000 },
      );
      const own = await cardRing();
      assert.equal(
        own.stroke,
        'rgb(45, 212, 191)',
        `the card Tab reached (${tabbed}) has a ${own.stroke} edge, not the accent`,
      );
      assert.equal(own.width, 2, `the card Tab reached (${tabbed}) has a ${own.width}px wide edge`);
      assert.equal(
        own.outline,
        'none',
        "the mode's outline is drawn in the page's own colours too, over the card's edge ring",
      );

      // A mode that forces every card's edge to the same system colour leaves the edge saying nothing
      // about the focus, so the ring is an outline there instead: the system highlight colour, held
      // off the edge the mode already draws.
      await page.emulateMedia({ forcedColors: 'active' });
      try {
        const forced = await cardRing();
        assert.equal(forced.outline, 'solid', 'a focused card has no outline in a forced colour mode');
        assert.ok(
          forced.width > 0 && forced.offset > 0,
          `the forced colour outline is ${forced.width}px wide and ${forced.offset}px off the card`,
        );
        assert.equal(
          forced.colour,
          forced.highlight,
          `the forced colour outline is ${forced.colour}, not the system highlight colour`,
        );
      } finally {
        await page.emulateMedia({ forcedColors: 'none' });
      }

      // A resize redraws the drawing, and the redraw replaces every card; the focus has to land on the
      // card for the same host rather than fall back to the page, or a keyboard user who resizes the
      // window has lost their place and the ring with it.
      const ringCard = `#diagram .node[data-host="${tabbed}"]`;
      const redrawn = (before) =>
        page.waitForFunction(
          ({ sel, was }) => {
            const card = document.querySelector(sel);
            return card && card !== was;
          },
          { sel: ringCard, was: before },
          { timeout: 15000 },
        );
      await page.focus(ringCard);
      const windowBox = page.viewportSize();
      const cardBefore = await page.$(ringCard);
      await page.setViewportSize({ width: windowBox.width - 80, height: windowBox.height });
      await redrawn(cardBefore);
      assert.equal(
        await page.evaluate(() => {
          const active = document.activeElement;
          return active ? active.getAttribute('data-host') : null;
        }),
        tabbed,
        'the redraw dropped the focus the keyboard was holding',
      );
      // Putting the window back redraws again, and the steps below measure a drawing that has to have
      // finished replacing itself.
      const cardResized = await page.$(ringCard);
      await page.setViewportSize(windowBox);
      await redrawn(cardResized);

      // The first offline host is the one the count is about, so the jump has to reach it without
      // reading the list, and it is only offered while there is one.
      await page.waitForFunction(
        () => {
          const jump = document.querySelector('#first-offline');
          return jump && !jump.hidden;
        },
        null,
        { timeout: 15000 },
      );
      assert.match(
        await page.getAttribute('#first-offline', 'title'),
        /db-01/,
        'the jump does not name the host that is offline',
      );
      await page.click('#first-offline');
      const jumped = await selection();
      assert.equal(jumped.id, 'db', `the jump went to ${jumped.id || 'no row'}`);
      assert.ok(
        jumped.inView && jumped.first,
        'the jump did not land on the offline row itself',
      );

      // The zoom pill is the one control whose whole effect is in the layout: a step has to resize
      // the drawn SVG, the label has to double as a reset, and the size an operator picked is kept
      // for the tab so a reload lands on it instead of snapping back to the panel's own size.
      const zoomLabel = async () => (await page.textContent('#zoom-level')).trim();
      const drawnWidth = () => page.$eval('#diagram', (svg) => Number(svg.getAttribute('width')));
      const zoomIs = (label) =>
        page.waitForFunction(
          (want) => document.querySelector('#zoom-level').textContent.trim() === want,
          label,
          { timeout: 10000 },
        );
      // The panel is measured from a finished page with the drawing out of its wrap, so a reload has
      // to land on the size the page was already drawing. The cards are drawn by the same build that
      // sizes the drawing, so a width read once they are there is the built one, not a later guess.
      const reloadWidth = async (label) => {
        await page.reload({ waitUntil: 'load' });
        await page.waitForSelector('#diagram .node-name', { timeout: 15000 });
        assert.equal(await zoomLabel(), label, `the reload did not land on ${label}`);
        return drawnWidth();
      };

      assert.equal(
        await zoomLabel(),
        '100%',
        'the pill does not start at the size the panel gives the drawing',
      );
      const at100 = await drawnWidth();
      assert.ok(at100 > 0, 'the drawing never got a size to zoom');

      await page.click('#zoom-in');
      await zoomIs('150%');
      // Half again, up to the rounding of two sizes the page sets separately.
      const at150 = await drawnWidth();
      assert.ok(
        Math.abs(at150 - at100 * 1.5) <= 2,
        `one step up did not draw the diagram half again as wide (${at100}px at 100%, ${at150}px at 150%)`,
      );

      // The label is the reset, so it has to put the drawing back exactly where it started.
      await page.click('#zoom-level');
      await zoomIs('100%');
      assert.equal(await drawnWidth(), at100, 'the reset did not give the drawing its own size back');

      const reloaded100 = await reloadWidth('100%');
      assert.ok(
        Math.abs(reloaded100 - at100) <= 1,
        `the reload drew the topology at ${reloaded100}px where it was ${at100}px`,
      );

      // And the size picked still applies over a reload, at that same size.
      await page.click('#zoom-in');
      await zoomIs('150%');
      const zoomed = await drawnWidth();
      const reloaded150 = await reloadWidth('150%');
      assert.ok(
        Math.abs(reloaded150 - zoomed) <= 1,
        `the reload drew the zoomed topology at ${reloaded150}px where it was ${zoomed}px`,
      );

      // The steps below run in a shorter window on purpose: at 100% the drawing then still covers the
      // view, so the scroll range can hold the middle and the check that the card is left on it is
      // exercised. At a window tall enough for the whole drawing to fit at 100% that check has
      // nothing to assert, so the loop counts the times it ran and fails if it never did.
      const windowBefore = page.viewportSize();
      const tallBox = await page.$eval('.diagram-wrap', (wrap) => wrap.clientHeight);
      await resizedTo({ width: windowBefore.width, height: 600 }, tallBox);

      // A zoom step keeps the middle of the view on the same part of the map. The view scrolls in
      // pixels, so a drawing that grows from its top-left corner slides the cards being watched out
      // of it: the card nearest the middle of the drawing is put in the middle of the view, and has
      // to stay there through every step in and out of that view.
      const anchor = await page.evaluate(() => {
        const wrap = document.querySelector('.diagram-wrap');
        wrap.scrollLeft = (wrap.scrollWidth - wrap.clientWidth) / 2;
        wrap.scrollTop = (wrap.scrollHeight - wrap.clientHeight) / 2;
        const area = wrap.getBoundingClientRect();
        let best = null;
        for (const card of document.querySelectorAll('#diagram .node')) {
          const box = card.getBoundingClientRect();
          const dx = box.left + box.width / 2 - area.left - wrap.clientWidth / 2;
          const dy = box.top + box.height / 2 - area.top - wrap.clientHeight / 2;
          const distance = dx * dx + dy * dy;
          if (!best || distance < best.distance) {
            best = { name: card.querySelector('.node-name').textContent.trim(), distance };
          }
        }
        return best && best.name;
      });
      assert.ok(anchor, 'the drawing has no card to anchor a zoom on');
      const offsetFromMiddle = (name) =>
        page.evaluate((want) => {
          const wrap = document.querySelector('.diagram-wrap');
          const card = [...document.querySelectorAll('#diagram .node')].find(
            (node) => node.querySelector('.node-name').textContent.trim() === want,
          );
          const box = card.getBoundingClientRect();
          const area = wrap.getBoundingClientRect();
          return {
            dx: box.left + box.width / 2 - area.left - wrap.clientWidth / 2,
            dy: box.top + box.height / 2 - area.top - wrap.clientHeight / 2,
            inside:
              box.left >= area.left &&
              box.right <= area.right &&
              box.top >= area.top &&
              box.bottom <= area.bottom,
            scrollX: wrap.scrollLeft,
            scrollY: wrap.scrollTop,
            viewW: wrap.clientWidth,
            viewH: wrap.clientHeight,
            roomX: wrap.scrollWidth - wrap.clientWidth,
            roomY: wrap.scrollHeight - wrap.clientHeight,
          };
        }, name);
      await page.evaluate((name) => {
        const wrap = document.querySelector('.diagram-wrap');
        const card = [...document.querySelectorAll('#diagram .node')].find(
          (node) => node.querySelector('.node-name').textContent.trim() === name,
        );
        const box = card.getBoundingClientRect();
        const area = wrap.getBoundingClientRect();
        wrap.scrollLeft += box.left + box.width / 2 - area.left - wrap.clientWidth / 2;
        wrap.scrollTop += box.top + box.height / 2 - area.top - wrap.clientHeight / 2;
      }, anchor);
      const middle = await offsetFromMiddle(anchor);
      assert.ok(
        Math.abs(middle.dx) <= 1 && Math.abs(middle.dy) <= 1,
        `${anchor} could not be put in the middle of the view (${Math.round(middle.dx)},${Math.round(middle.dy)})`,
      );

      const widthBeforeStep = await drawnWidth();
      await page.click('#zoom-in');
      await zoomIs('200%');
      assert.ok(
        Math.abs((await drawnWidth()) - widthBeforeStep * (200 / 150)) <= 3,
        'the zoom step did not resize the drawing, so nothing could drift',
      );
      const afterIn = await offsetFromMiddle(anchor);
      assert.ok(
        Math.abs(afterIn.dx) <= 3 && Math.abs(afterIn.dy) <= 3,
        `zooming in moved ${anchor} to ${Math.round(afterIn.dx)},${Math.round(afterIn.dy)} from the middle of the view`,
      );

      await page.click('#zoom-out');
      await zoomIs('150%');
      const afterOut = await offsetFromMiddle(anchor);
      assert.ok(
        Math.abs(afterOut.dx) <= 3 && Math.abs(afterOut.dy) <= 3,
        `zooming out moved ${anchor} to ${Math.round(afterOut.dx)},${Math.round(afterOut.dy)} from the middle of the view`,
      );

      // The steps below 150% have to hold the same place too. The middle is taken in drawing units
      // and put back as far as the scroll range allows: while the drawing covers the view that keeps
      // the card on the middle, and once the drawing is smaller than the view there is nothing to
      // scroll — the whole map is in view and the clamp lands at 0. Every step is checked for its
      // size and for that placement, so a step that left the scroll where it was cannot pass; every
      // time the range can reach the middle the card is required to be on it, and the count is
      // asserted below so a window where that never happens fails instead of passing quietly.
      const clamp = (value, high) => Math.max(0, Math.min(high, value));
      let centreChecks = 0;
      let fromZoom = 150;
      let was = await offsetFromMiddle(anchor);
      for (const label of ['100%', '75%', '50%']) {
        const toZoom = Number(label.slice(0, -1));
        const ratio = toZoom / fromZoom;
        fromZoom = toZoom;
        const widthBefore = await drawnWidth();
        await page.click('#zoom-out');
        await zoomIs(label);
        assert.ok(
          Math.abs((await drawnWidth()) - widthBefore * ratio) <= 3,
          `the step to ${label} did not resize the drawing, so nothing could drift`,
        );
        const now = await offsetFromMiddle(anchor);
        const wantX = clamp((was.scrollX + was.viewW / 2) * ratio - now.viewW / 2, now.roomX);
        const wantY = clamp((was.scrollY + was.viewH / 2) * ratio - now.viewH / 2, now.roomY);
        assert.ok(
          Math.abs(now.scrollX - wantX) <= 2 && Math.abs(now.scrollY - wantY) <= 2,
          `the step to ${label} left the map at ${Math.round(now.scrollX)},${Math.round(now.scrollY)} where holding the middle is ${Math.round(wantX)},${Math.round(wantY)}`,
        );
        assert.ok(now.inside, `the step to ${label} left ${anchor} outside the view`);
        // Where the scroll range can reach the middle the card has to be on it; at the drawing's
        // edge the clamp is all a step can do, and the card being in view is what is left to check.
        if (wantX > 0 && wantX < now.roomX) {
          centreChecks += 1;
          assert.ok(
            Math.abs(now.dx) <= 3,
            `the step to ${label} put ${anchor} ${Math.round(now.dx)}px off the middle of the view across`,
          );
        }
        if (wantY > 0 && wantY < now.roomY) {
          centreChecks += 1;
          assert.ok(
            Math.abs(now.dy) <= 3,
            `the step to ${label} put ${anchor} ${Math.round(now.dy)}px off the middle of the view down`,
          );
        }
        was = now;
      }
      assert.ok(
        centreChecks > 0,
        'no step below 150% could reach the middle of the view, so the anchored card was never checked against it',
      );

      // Back to the window and the size the rest of the checks were written for: they need a drawing
      // with room to scroll.
      for (let i = 0; i < 3; i += 1) await page.click('#zoom-in');
      await zoomIs('150%');
      await forgetRebuild();
      await page.setViewportSize(windowBefore);
      // The panel is measured on a frame and the drawing rebuilt from it; the edge check below
      // measures cards in that drawing, so it waits for the rebuild rather than running against the
      // one the 600px window left behind.
      await rebuiltAt(tallBox);

      // A step taken at the map's edge has no room to hold the middle: a card near a corner is closer
      // to the drawing's edge than half a view on at least one axis, so it cannot be centred and the
      // view is panned hard into its corner — the closest the wrap can get. The step out has to clamp
      // there rather than scroll past the edge, the step back in has to return to the edge instead of
      // walking the map inward from it, and the card has to stay in view throughout.
      const corner = await page.evaluate(() => {
        const wrap = document.querySelector('.diagram-wrap');
        const rect = document.querySelector('#diagram').getBoundingClientRect();
        const corners = [
          { name: 'top-left', x: rect.left, y: rect.top, left: 0, top: 0 },
          { name: 'top-right', x: rect.right, y: rect.top, left: 1, top: 0 },
          { name: 'bottom-left', x: rect.left, y: rect.bottom, left: 0, top: 1 },
          { name: 'bottom-right', x: rect.right, y: rect.bottom, left: 1, top: 1 },
        ];
        let nearest = null;
        for (const card of document.querySelectorAll('#diagram .node')) {
          const box = card.getBoundingClientRect();
          for (const spot of corners) {
            const distance =
              (box.left + box.width / 2 - spot.x) ** 2 +
              (box.top + box.height / 2 - spot.y) ** 2;
            if (!nearest || distance < nearest.distance) {
              nearest = {
                card: card.querySelector('.node-name').textContent.trim(),
                corner: spot.name,
                left: spot.left,
                top: spot.top,
                distance,
              };
            }
          }
        }
        wrap.scrollLeft = nearest.left * (wrap.scrollWidth - wrap.clientWidth);
        wrap.scrollTop = nearest.top * (wrap.scrollHeight - wrap.clientHeight);
        return nearest;
      });
      const atCorner = await offsetFromMiddle(corner.card);
      assert.ok(atCorner.inside, `${corner.card} is not in view at the ${corner.corner} corner`);
      assert.ok(
        Math.abs(atCorner.scrollX - corner.left * atCorner.roomX) <= 1 &&
          Math.abs(atCorner.scrollY - corner.top * atCorner.roomY) <= 1,
        `the view did not pan to the ${corner.corner} corner`,
      );
      const widthAtCorner = await drawnWidth();
      await page.click('#zoom-out');
      await zoomIs('100%');
      assert.ok(
        Math.abs((await drawnWidth()) - widthAtCorner * (100 / 150)) <= 3,
        'the step out at the edge did not resize the drawing, so nothing could clamp',
      );
      const steppedOut = await offsetFromMiddle(corner.card);
      const outX = clamp(
        (atCorner.scrollX + atCorner.viewW / 2) * (100 / 150) - steppedOut.viewW / 2,
        steppedOut.roomX,
      );
      const outY = clamp(
        (atCorner.scrollY + atCorner.viewH / 2) * (100 / 150) - steppedOut.viewH / 2,
        steppedOut.roomY,
      );
      assert.ok(
        Math.abs(steppedOut.scrollX - outX) <= 2 && Math.abs(steppedOut.scrollY - outY) <= 2,
        `the step out at the ${corner.corner} edge scrolled to ${Math.round(steppedOut.scrollX)},${Math.round(steppedOut.scrollY)} where the edge is ${Math.round(outX)},${Math.round(outY)}`,
      );
      assert.ok(
        steppedOut.scrollX >= 0 &&
          steppedOut.scrollX <= steppedOut.roomX + 1 &&
          steppedOut.scrollY >= 0 &&
          steppedOut.scrollY <= steppedOut.roomY + 1,
        `the step out at the ${corner.corner} edge scrolled past it`,
      );
      assert.ok(
        outX <= 1 || outY <= 1 || outX >= steppedOut.roomX - 1 || outY >= steppedOut.roomY - 1,
        'the step out at the edge never reached the clamp, so the edge path was not covered',
      );
      assert.ok(steppedOut.inside, `the step out at the ${corner.corner} edge lost ${corner.card}`);

      await page.click('#zoom-in');
      await zoomIs('150%');
      assert.ok(
        Math.abs((await drawnWidth()) - widthAtCorner) <= 3,
        'the step back in at the edge did not give the drawing its size back',
      );
      const steppedIn = await offsetFromMiddle(corner.card);
      assert.ok(steppedIn.inside, `the step back in at the ${corner.corner} edge lost ${corner.card}`);
      assert.ok(
        Math.abs(steppedIn.scrollX - atCorner.scrollX) <= 1 &&
          Math.abs(steppedIn.scrollY - atCorner.scrollY) <= 1,
        `the step back in at the ${corner.corner} edge landed at ${Math.round(steppedIn.scrollX)},${Math.round(steppedIn.scrollY)} where it started at ${Math.round(atCorner.scrollX)},${Math.round(atCorner.scrollY)}: the view walked in from the edge`,
      );
      assert.ok(
        Math.abs(steppedIn.dx - atCorner.dx) <= 1 && Math.abs(steppedIn.dy - atCorner.dy) <= 1,
        `the step back in moved ${corner.card} from ${Math.round(atCorner.dx)},${Math.round(atCorner.dy)} to ${Math.round(steppedIn.dx)},${Math.round(steppedIn.dy)} from the middle`,
      );

      // The zoomed drawing is the one that scrolls, and every frame measures the panel by taking
      // the drawing out of its wrap — which empties the wrap and clamps its offset to the top. An
      // operator who scrolled has to stay where they scrolled to across the frames that follow.
      const scrolled = await page.evaluate(() => {
        const wrap = document.querySelector('.diagram-wrap');
        wrap.scrollTop = Math.min(240, wrap.scrollHeight - wrap.clientHeight);
        wrap.scrollLeft = Math.min(90, wrap.scrollWidth - wrap.clientWidth);
        return { top: wrap.scrollTop, left: wrap.scrollLeft };
      });
      assert.ok(scrolled.top > 0, 'the zoomed drawing does not scroll, so nothing holds an offset');
      // A frame measures the panel by taking the drawing out of its wrap, which pulls the offset to the
      // top before it is put back — one frame running is what this check needs, so it waits for the
      // page's next frame rather than for a second to pass.
      await nextFrame();
      const held = await page.$eval('.diagram-wrap', (wrap) => ({
        top: wrap.scrollTop,
        left: wrap.scrollLeft,
      }));
      assert.ok(
        Math.abs(held.top - scrolled.top) <= 1 && Math.abs(held.left - scrolled.left) <= 1,
        `a stream frame reset the scrolled drawing from ${scrolled.top},${scrolled.left} to ${held.top},${held.left}`,
      );

      // A rebuild also comes from the window: the panel's size is part of the layout's signature, so
      // a resize redraws the drawing. That measurement takes the panel with the drawing out of its
      // wrap — were it read from the drawing's position instead, a panned map would measure a
      // different panel and come back at another size. Each redraw builds new layers, and holding
      // the current one is what stops a resize that never rebuilt from passing: its size, cap and
      // scroll would be unchanged for the wrong reason, and the check would prove nothing.
      //
      // The window only has to change size and change back. A smaller window can re-wrap the layout
      // by itself — the page gains a scrollbar, the panel narrows, and the drawing is laid out for
      // that narrower panel — so the drawing and the cap are compared at the size the check started
      // from, while the scroll offset has to hold at every size along the way.
      const geometry = () =>
        page.evaluate(() => {
          const wrap = document.querySelector('.diagram-wrap');
          const svg = document.querySelector('#diagram');
          return {
            width: Number(svg.getAttribute('width')),
            height: Number(svg.getAttribute('height')),
            cap: document.querySelector('.notices').style.maxHeight,
            top: wrap.scrollTop,
            left: wrap.scrollLeft,
            boxHeight: wrap.clientHeight,
          };
        });
      // A shorter pan than the frame check above uses, so the smaller window still has room for it
      // and a clamp cannot read as a reset.
      await page.evaluate(() => {
        const wrap = document.querySelector('.diagram-wrap');
        wrap.scrollTop = Math.min(120, wrap.scrollHeight - wrap.clientHeight);
      });
      const pannedAt150 = await geometry();
      const viewport = page.viewportSize();
      const resized = async (height, changed) => {
        await resizedTo({ width: viewport.width, height }, pannedAt150.boxHeight, { changed });
        return geometry();
      };
      const shorter = await resized(viewport.height - 20, true);
      assert.ok(
        Math.abs(shorter.top - pannedAt150.top) <= 1 &&
          Math.abs(shorter.left - pannedAt150.left) <= 1,
        `the shorter window reset the scrolled diagram from ${pannedAt150.top},${pannedAt150.left} to ${shorter.top},${shorter.left}`,
      );

      const back = await resized(viewport.height, false);
      // Back at the size it started from, everything has to be what it was: the same panel, measured
      // while panned, gives the same drawing, the same strip and the same offset.
      assert.ok(
        Math.abs(back.width - pannedAt150.width) <= 1 &&
          Math.abs(back.height - pannedAt150.height) <= 1,
        `the resize round trip redrew the panned diagram at ${back.width}x${back.height}, not ${pannedAt150.width}x${pannedAt150.height}`,
      );
      assert.equal(
        back.cap,
        pannedAt150.cap,
        `the resize round trip changed the message-bar cap from ${pannedAt150.cap} to ${back.cap}`,
      );
      assert.ok(
        Math.abs(back.top - pannedAt150.top) <= 1 && Math.abs(back.left - pannedAt150.left) <= 1,
        `the resize round trip reset the scrolled diagram from ${pannedAt150.top},${pannedAt150.left} to ${back.top},${back.left}`,
      );

      // The zoom is remembered for the tab across a reload, and where the map was scrolled is kept
      // with it: a refresh lands on the same picture, in the same place, not back at the top. The
      // page is still at 150% and panned here, which is the picture the offset is restored into.
      const beforeReload = await page.$eval('.diagram-wrap', (wrap) => wrap.scrollTop);
      assert.ok(
        beforeReload > 0,
        'the drawing is not scrolled, so a restored offset cannot be told from the top',
      );
      await page.reload({ waitUntil: 'load' });
      await page.waitForSelector('#diagram .node-name', { timeout: 15000 });
      assert.equal(await zoomLabel(), '150%', 'the reload lost the zoom the offset is restored into');
      const afterReload = await page.$eval('.diagram-wrap', (wrap) => wrap.scrollTop);
      assert.ok(
        Math.abs(afterReload - beforeReload) <= 1,
        `the reload put the scrolled map back at ${afterReload}px, not ${beforeReload}px`,
      );

      // A rebuild lays the cards out again, and on a panel wide enough to scale the drawing up, the
      // drawing's own size moves with them: a point a step was holding from the old drawing maps
      // somewhere else on the new one. The focus is set at 200%, hosts are added through the dialog
      // until the rebuilt drawing has another size and scale, and the step out then has to hold the
      // middle of the drawing that is there now. The window is widened for this and put back before
      // the reset below.
      const wideBefore = page.viewportSize();
      const panelBefore = await page.$eval('.diagram-wrap', (wrap) => wrap.clientHeight);
      // A width that happened to hold still can be the old drawing, and the old drawing is not scaled by
      // the wider window at all.
      await resizedTo({ width: 1920, height: 1000 }, panelBefore);

      await page.click('#zoom-in');
      await zoomIs('200%');
      const beforeRebuild = await page.evaluate(() => {
        const svg = document.querySelector('#diagram');
        const [, , width, height] = svg.getAttribute('viewBox').split(' ').map(Number);
        return {
          layout: `${width}x${height}`,
          scale: Number(svg.getAttribute('width')) / (width * 2),
        };
      });
      assert.ok(
        beforeRebuild.scale > 1,
        `the wide window drew the diagram at ${beforeRebuild.scale.toFixed(3)}x, so a rebuilt point could not be told from the middle`,
      );

      // Hosts added through the dialog join a tier that wraps once it has four cards: the third
      // leaves the layout alone and the fourth puts it on another row. The loop stops at the first
      // drawing that has both another layout and another scale; three tries cover the fixture, and
      // the assertions below fail rather than pass without the reset being exercised.
      let added = 0;
      while (added < 3) {
        const now = await page.evaluate(() => {
          const svg = document.querySelector('#diagram');
          const [, , width, height] = svg.getAttribute('viewBox').split(' ').map(Number);
          return {
            layout: `${width}x${height}`,
            scale: Number(svg.getAttribute('width')) / (width * 2),
          };
        });
        if (
          now.layout !== beforeRebuild.layout &&
          Math.abs(now.scale - beforeRebuild.scale) > 0.01
        ) {
          break;
        }
        added += 1;
        const rows = await page.$$eval('#hosts .host-row', (counted) => counted.length);
        const nodes = await page.$$eval('#diagram .node-name', (counted) => counted.length);
        const panel = await page.$eval('.diagram-wrap', (wrap) => wrap.clientHeight);
        await forgetRebuild();
        await page.click('#add-host');
        await page.waitForSelector('#add-dialog[open]', { timeout: 10000 });
        await page.fill('#add-form input[name="name"]', `zoom-${added}`);
        await page.fill('#add-form input[name="address"]', `192.168.1.${90 + added}`);
        await page.fill('#add-form input[name="port"]', '22');
        await page.click('#add-form button[type="submit"]');
        await page.waitForFunction(
          (count) => document.querySelectorAll('#hosts .host-row').length === count,
          rows + 1,
          { timeout: 15000 },
        );
        await page.waitForFunction(
          (count) => document.querySelectorAll('#diagram .node-name').length === count,
          nodes + 1,
          { timeout: 15000 },
        );
        await rebuiltAt(panel);
      }
      const rebuiltDrawing = await page.evaluate(() => {
        const svg = document.querySelector('#diagram');
        const [, , width, height] = svg.getAttribute('viewBox').split(' ').map(Number);
        return {
          layout: `${width}x${height}`,
          scale: Number(svg.getAttribute('width')) / (width * 2),
        };
      });
      assert.notEqual(
        rebuiltDrawing.layout,
        beforeRebuild.layout,
        `adding ${added} host(s) left the drawing at ${beforeRebuild.layout}, where a stale focus cannot be told from the middle`,
      );
      assert.ok(
        Math.abs(rebuiltDrawing.scale - beforeRebuild.scale) > 0.01,
        `adding ${added} host(s) left the drawing at ${rebuiltDrawing.scale.toFixed(3)}x, where a stale focus cannot be told from the middle`,
      );

      const drawnAt200 = await page.evaluate(() => {
        const wrap = document.querySelector('.diagram-wrap');
        const svg = document.querySelector('#diagram');
        const [, , width, height] = svg.getAttribute('viewBox').split(' ').map(Number);
        return {
          layout: `${width}x${height}`,
          top: wrap.scrollTop,
          left: wrap.scrollLeft,
          viewWidth: wrap.clientWidth,
          viewHeight: wrap.clientHeight,
          roomWidth: wrap.scrollWidth - wrap.clientWidth,
          roomHeight: wrap.scrollHeight - wrap.clientHeight,
        };
      });

      await page.click('#zoom-out');
      await zoomIs('150%');
      const steppedAfterRebuild = await page.evaluate(() => {
        const wrap = document.querySelector('.diagram-wrap');
        return {
          top: wrap.scrollTop,
          left: wrap.scrollLeft,
          viewWidth: wrap.clientWidth,
          viewHeight: wrap.clientHeight,
          roomWidth: wrap.scrollWidth - wrap.clientWidth,
          roomHeight: wrap.scrollHeight - wrap.clientHeight,
        };
      });
      const clampTo = (value, room) => Math.max(0, Math.min(room, value));
      const wantLeft = clampTo(
        (drawnAt200.left + drawnAt200.viewWidth / 2) * 0.75 - steppedAfterRebuild.viewWidth / 2,
        steppedAfterRebuild.roomWidth,
      );
      const wantTop = clampTo(
        (drawnAt200.top + drawnAt200.viewHeight / 2) * 0.75 - steppedAfterRebuild.viewHeight / 2,
        steppedAfterRebuild.roomHeight,
      );
      assert.ok(
        Math.abs(steppedAfterRebuild.left - wantLeft) <= 2 &&
          Math.abs(steppedAfterRebuild.top - wantTop) <= 2,
        `the step after the rebuild landed at ${Math.round(steppedAfterRebuild.left)},${Math.round(steppedAfterRebuild.top)} where the middle of the drawing now at ${drawnAt200.layout} is ${Math.round(wantLeft)},${Math.round(wantTop)}: it held a point from the drawing it replaced`,
      );

      await resizedTo(wideBefore, panelBefore, { changed: false });

      // Left at its own size, so whatever runs after this sees the page the way it loaded.
      await page.click('#zoom-level');
      await zoomIs('100%');

      // The Walk button in a host's editor reads the saved check and lists what the device holds,
      // which is how an OID is found without a shell. The host is added over the API and points at
      // a fake agent in this process, so the page runs a real walk while the test waits. It runs
      // before the offline check below, which counts the rows and names that must stay put.
      const walkObjects = [
        ['1.3.6.1.2.1.1.1.0', ber(0x04, Buffer.from('TrueNAS-SCALE-24.04'))],
        ['1.3.6.1.2.1.1.3.0', ber(0x43, unsignedBytes(123456700))],
      ];
      const walkAgent = await fakeAgent((request) => nextInTable(request, walkObjects, '1.3.6.1.2.1'));
      try {
        const added = await fetch(`${server.base}/api/hosts`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'snmp-01',
            address: '127.0.0.1',
            type: 'snmp',
            port: walkAgent.port,
            parent: 'sw',
          }),
        });
        const addedText = await added.text();
        assert.equal(added.status, 201, addedText);
        const walkId = JSON.parse(addedText).nodes.find((node) => node.name === 'snmp-01').id;
        await page.waitForSelector(`#hosts .host-row[data-id="${walkId}"] .host-edit`, { timeout: 15000 });
        await page.click(`#hosts .host-row[data-id="${walkId}"] .host-edit`);

        // A reading joins the check by typing its label and its OID, with no walk: a host that
        // cannot be walked is exactly when a reading has to be added by hand.
        await page.click('#add-dialog .snmp-extra-add');
        await page.fill('#add-dialog .snmp-extra-add-label', 'descr');
        await page.fill('#add-dialog .snmp-extra-add-form .snmp-extra-oid-input', '1.3.6.1.2.1.1.1.0');
        await page.click('#add-dialog .snmp-extra-add-form button[type="submit"]');
        await page.waitForFunction(
          () => document.querySelector('#add-dialog .snmp-extra-msg').textContent === 'Added descr',
          null,
          { timeout: 15000 },
        );
        const beforeWalk = await page.$$eval('#add-dialog .snmp-extra', (rows) =>
          rows.map((row) => ({
            label: row.querySelector('.snmp-extra-label').textContent,
            oid: row.querySelector('.snmp-extra-oid').textContent,
            buttons: [...row.querySelectorAll('button')].map((button) => button.textContent),
          })),
        );
        assert.deepEqual(beforeWalk, [
          { label: 'descr', oid: '1.3.6.1.2.1.1.1.0', buttons: ['Change', 'Limit', 'Remove'] },
        ]);
        assert.deepEqual(
          JSON.parse(fs.readFileSync(server.configPath, 'utf8')).nodes.find((node) => node.name === 'snmp-01')
            .check.oids,
          { descr: '1.3.6.1.2.1.1.1.0' },
        );
        await page.click('#add-dialog .snmp-extra-limit');
        await page.fill('#add-dialog .snmp-extra-limit-input', '70');
        await page.click('#add-dialog .snmp-extra-limit-form button[type="submit"]');
        await page.waitForFunction(
          () =>
            document.querySelector('#add-dialog .snmp-extra-msg').textContent ===
            'descr warns above 70',
          null,
          { timeout: 15000 },
        );
        assert.equal(
          await page.$eval('#add-dialog .snmp-extra-above', (above) => above.textContent),
          'above 70',
        );
        assert.deepEqual(
          JSON.parse(fs.readFileSync(server.configPath, 'utf8')).nodes.find((node) => node.name === 'snmp-01')
            .check.oids,
          { descr: { oid: '1.3.6.1.2.1.1.1.0', above: 70 } },
        );

        await page.click('#add-dialog .snmp-walk');
        await page.waitForFunction(
          () => {
            const out = document.querySelector('#add-dialog .snmp-walk-out');
            return out && !out.hidden && out.textContent.includes('1.3.6.1.2.1.1.1.0');
          },
          null,
          { timeout: 15000 },
        );
        const walked = await page.$eval('#add-dialog .snmp-walk-out', (panel) => ({
          summary: panel.querySelector('.snmp-walk-summary').textContent,
          rows: [...panel.querySelectorAll('.snmp-oid')].map((row) => row.textContent),
          copyAll: Boolean(panel.querySelector('.snmp-copy-all')),
        }));
        assert.equal(walked.summary, `127.0.0.1:${walkAgent.port} — 2 objects`);
        assert.deepEqual(walked.rows, [
          '1.3.6.1.2.1.1.1.0 = TrueNAS-SCALE-24.04',
          '1.3.6.1.2.1.1.3.0 = 123456700',
        ]);
        assert.ok(walked.copyAll, 'the walk result has no Copy all button');

        // A line copies its OID alone; Copy all copies every line as shown.
        await page.click('#add-dialog .snmp-oid');
        await page.waitForFunction(
          () => document.querySelector('#add-dialog .snmp-walk-msg').textContent === 'OID copied',
          null,
          { timeout: 5000 },
        );
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '1.3.6.1.2.1.1.1.0');

        await page.click('#add-dialog .snmp-copy-all');
        await page.waitForFunction(
          () => document.querySelector('#add-dialog .snmp-walk-msg').textContent === '2 lines copied',
          null,
          { timeout: 5000 },
        );
        assert.equal(
          await page.evaluate(() => navigator.clipboard.readText()),
          '1.3.6.1.2.1.1.1.0 = TrueNAS-SCALE-24.04\n1.3.6.1.2.1.1.3.0 = 123456700',
        );

        // A plain HTTP page on a LAN has no navigator.clipboard, which is the reason the textarea
        // fallback exists. It is hidden for one copy, then given back to read what was written.
        await page.evaluate(() =>
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }),
        );
        await page.click('#add-dialog .snmp-oid-row:nth-of-type(2) .snmp-oid');
        await page.waitForFunction(
          () => document.querySelector('#add-dialog .snmp-walk-msg').textContent === 'OID copied',
          null,
          { timeout: 5000 },
        );
        await page.evaluate(() => delete navigator.clipboard);
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '1.3.6.1.2.1.1.3.0');

        // A line whose OID the check already reads has nothing to add: it names the label that
        // reads it, and the other line stays usable.
        assert.deepEqual(
          await page.$$eval('#add-dialog .snmp-oid-row .snmp-add', (buttons) =>
            buttons.map((button) => ({ disabled: button.disabled, title: button.title })),
          ),
          [
            { disabled: true, title: 'That OID is already read as "descr"' },
            { disabled: false, title: 'Read this OID with the check' },
          ],
        );

        // Add on a walk line opens the same form with that OID filled in, so the label is the one
        // thing left to type and the reading lands in the list above.
        await page.click('#add-dialog .snmp-oid-row:nth-of-type(2) .snmp-add');
        await page.fill('#add-dialog .snmp-extra-add-label', 'temp');
        await page.click('#add-dialog .snmp-extra-add-form button[type="submit"]');
        await page.waitForFunction(
          () => document.querySelector('#add-dialog .snmp-extra-msg').textContent === 'Added temp',
          null,
          { timeout: 15000 },
        );
        const readings = await page.$$eval('#add-dialog .snmp-extra', (rows) =>
          rows.map((row) => row.querySelector('.snmp-extra-label').textContent),
        );
        assert.deepEqual(readings, ['descr', 'temp']);
        // The line that just added temp is out of work too, without a second walk.
        assert.deepEqual(
          await page.$$eval('#add-dialog .snmp-oid-row .snmp-add', (buttons) =>
            buttons.map((button) => button.disabled),
          ),
          [true, true],
          'a walk line still offers an OID the check now reads',
        );
        assert.deepEqual(
          JSON.parse(fs.readFileSync(server.configPath, 'utf8')).nodes.find((node) => node.name === 'snmp-01')
            .check.oids,
          { descr: { oid: '1.3.6.1.2.1.1.1.0', above: 70 }, temp: '1.3.6.1.2.1.1.3.0' },
        );

        // Each reading shows the value the check last read and the age of that answer, so a
        // mistyped OID or one the device does not hold does not look like a good reading. The
        // frame is applied here because this suite's monitor is in demo mode and reads no OIDs.
        const shown = await page.evaluate(async () => {
          const frame = await (await fetch('/api/state')).json();
          const node = frame.nodes.find((entry) => entry.name === 'snmp-01');
          node.metrics = {
            ...node.metrics,
            extra: [
              { label: 'descr', oid: '1.3.6.1.2.1.1.1.0', value: 'TrueNAS-SCALE-24.04' },
              { label: 'temp', oid: '1.3.6.1.2.1.1.3.0', value: null },
            ],
          };
          node.lastOkAt = frame.now - 5000;
          apply(frame);
          const row = document.querySelector('#add-dialog');
          return {
            values: [...row.querySelectorAll('.snmp-extra-value')].map((value) => ({
              text: value.textContent,
              title: value.title,
            })),
            age: row.querySelector('.snmp-extra-age').textContent,
          };
        });
        assert.deepEqual(shown.values, [
          { text: 'TrueNAS-SCALE-24.04', title: 'TrueNAS-SCALE-24.04' },
          { text: 'no answer', title: 'The device does not hold this OID' },
        ]);
        assert.equal(shown.age, 'read 5s ago');

        // The list follows the saved check: a reading added from another tab lands here too, and a
        // reading removed there leaves.
        const joined = await fetch(`${server.base}/api/nodes/${walkId}/oids`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ label: 'extra', oid: '1.3.6.1.2.1.1.5.0' }),
        });
        assert.equal(joined.status, 200, await joined.text());
        await page.waitForFunction(
          () =>
            [...document.querySelectorAll('#add-dialog .snmp-extra-label')]
              .map((label) => label.textContent)
              .join() === 'descr,temp,extra',
          null,
          { timeout: 15000 },
        );
        const left = await fetch(`${server.base}/api/nodes/${walkId}/oids/extra`, {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
        });
        assert.equal(left.status, 200, await left.text());
        await page.waitForFunction(
          () =>
            [...document.querySelectorAll('#add-dialog .snmp-extra-label')]
              .map((label) => label.textContent)
              .join() === 'descr,temp',
          null,
          { timeout: 15000 },
        );

        // A form that can see why it cannot save must not ask the server first, so every request
        // that reaches an OID route is counted from here, and a refusal with one behind it fails.
        const oidRequests = [];
        page.on('request', (request) => {
          if (request.url().includes('/oids')) oidRequests.push(`${request.method()} ${request.url()}`);
        });
        const refused = (text) =>
          page.waitForFunction(
            (want) => document.querySelector('#add-dialog .snmp-extra-msg.bad')?.textContent === want,
            text,
            { timeout: 5000 },
          );
        const submit = (form) =>
          page.click(`#add-dialog .${form} button[type="submit"]`);

        // A typo, an OID another label reads and a label the list already has are each refused by
        // the form, in the words the server would use, and the readings stay as they were.
        await page.click('#add-dialog .snmp-extra-add');
        await page.fill('#add-dialog .snmp-extra-add-label', 'fresh');
        await page.fill('#add-dialog .snmp-extra-add-form .snmp-extra-oid-input', 'abc');
        await submit('snmp-extra-add-form');
        await refused('OID must be a dotted number');
        await page.fill('#add-dialog .snmp-extra-add-form .snmp-extra-oid-input', '1.3.6.1.2.1.1.1.0');
        await submit('snmp-extra-add-form');
        await refused('That OID is already read as "descr"');
        await page.fill('#add-dialog .snmp-extra-add-label', 'temp');
        await page.fill('#add-dialog .snmp-extra-add-form .snmp-extra-oid-input', '1.3.6.1.2.1.1.9.0');
        await submit('snmp-extra-add-form');
        await refused('An OID is already read as "temp"');
        await page.click('#add-dialog .snmp-extra-add-form button[type="button"]');

        await page.click('#add-dialog .snmp-extra:nth-of-type(1) .snmp-extra-change');
        await page.fill('#add-dialog .snmp-extra-oid-input', '1');
        await submit('snmp-extra-change-form');
        await refused('OID must be a dotted number');
        await page.fill('#add-dialog .snmp-extra-oid-input', '1.3.6.1.2.1.1.3.0');
        await submit('snmp-extra-change-form');
        await refused('That OID is already read as "temp"');
        await page.click('#add-dialog .snmp-extra-change-form button[type="button"]');

        assert.deepEqual(oidRequests, [], 'a form refused a reading after asking the server');
        assert.deepEqual(
          await page.$$eval('#add-dialog .snmp-extra', (rows) =>
            rows.map((row) => row.querySelector('.snmp-extra-label').textContent),
          ),
          ['descr', 'temp'],
          'a refused form changed the readings',
        );

        // Change asks for the OID in the row, because a typed one is what an unreachable host
        // leaves, and the limit stays with the label it belongs to.
        await page.click('#add-dialog .snmp-extra:nth-of-type(1) .snmp-extra-change');
        await page.fill('#add-dialog .snmp-extra-oid-input', '1.3.6.1.2.1.1.2.0');
        await page.click('#add-dialog .snmp-extra-change-form button[type="submit"]');
        await page.waitForFunction(
          () =>
            document.querySelector('#add-dialog .snmp-extra-msg').textContent ===
            'Changed descr to 1.3.6.1.2.1.1.2.0',
          null,
          { timeout: 15000 },
        );
        const changed = await page.$eval('#add-dialog .snmp-extra-oid', (oid) => oid.textContent);
        assert.equal(changed, '1.3.6.1.2.1.1.2.0');
        // The OID descr left is free again, so its walk line offers Add once more.
        assert.deepEqual(
          await page.$$eval('#add-dialog .snmp-oid-row .snmp-add', (buttons) =>
            buttons.map((button) => button.disabled),
          ),
          [false, true],
          'a walk line still offered an OID that no reading reads',
        );
        assert.deepEqual(
          JSON.parse(fs.readFileSync(server.configPath, 'utf8')).nodes.find((node) => node.name === 'snmp-01')
            .check.oids,
          { descr: { oid: '1.3.6.1.2.1.1.2.0', above: 70 }, temp: '1.3.6.1.2.1.1.3.0' },
        );

        // Remove takes each reading out of the check, and the last one takes the list with it.
        await page.click('#add-dialog .snmp-extra:nth-of-type(2) .snmp-extra-remove');
        await page.waitForFunction(
          () => document.querySelector('#add-dialog .snmp-extra-msg').textContent === 'Removed temp',
          null,
          { timeout: 15000 },
        );
        await page.click('#add-dialog .snmp-extra-remove');
        await page.waitForFunction(
          () => document.querySelector('#add-dialog .snmp-extra-msg').textContent === 'Removed descr',
          null,
          { timeout: 15000 },
        );
        const dropped = JSON.parse(fs.readFileSync(server.configPath, 'utf8')).nodes.find(
          (node) => node.name === 'snmp-01',
        );
        // The last reading went with its map, so the file still passes --check.
        assert.equal('oids' in dropped.check, false);
        // The section stays with its Add button, so a reading can be added by hand again.
        assert.equal(
          await page.evaluate(() => document.querySelectorAll('#add-dialog .snmp-extra').length),
          0,
        );
        assert.equal(
          await page.evaluate(() => document.querySelector('#add-dialog .snmp-extra-add').hidden),
          false,
        );

        // The walk disabled its own button, so the focus is not in the form anymore: Cancel is
        // clicked, and the page that the later steps see is the one that loaded.
        await page.click('#add-cancel');
        await page.waitForFunction(() => !document.querySelector('#add-dialog').open, null, {
          timeout: 15000,
        });

        // A check reads at most ten extra OIDs, and the eleventh is refused by the form rather than
        // by a round trip. The list is built from the check the editor opened, so the ten are saved
        // first and a state that carries them is waited for before the editor is opened.
        const full = [];
        for (let i = 1; i <= 10; i += 1) {
          const filled = await fetch(`${server.base}/api/nodes/${walkId}/oids`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ label: `read${i}`, oid: `1.3.6.1.2.1.2.2.1.${i}.0` }),
          });
          assert.equal(filled.status, 200, await filled.text());
          full.push(`read${i}`);
        }
        await page.waitForFunction(
          (id) => {
            const node = state && state.nodes.find((entry) => entry.id === id);
            return Boolean(
              node && node.check && node.check.oids && Object.keys(node.check.oids).length === 10,
            );
          },
          walkId,
          { timeout: 15000 },
        );
        await page.click(`#hosts .host-row[data-id="${walkId}"] .host-edit`);
        await page.waitForSelector('#add-dialog .snmp-extra-add', { timeout: 15000 });
        const beforeFull = oidRequests.length;
        // The dead end is not offered: Add is disabled with the reason in its title, and a click
        // that a disabled button would swallow opens no form and sends nothing.
        const fullAdd = await page.$eval('#add-dialog .snmp-extra-add', (button) => ({
          disabled: button.disabled,
          title: button.title,
        }));
        assert.equal(fullAdd.disabled, true, 'a full check still offers Add');
        assert.equal(
          fullAdd.title,
          'This check reads at most 10 OIDs, so remove one to add another',
          `a full check's Add says ${JSON.stringify(fullAdd.title)}`,
        );
        await page.click('#add-dialog .snmp-extra-add', { force: true });
        assert.equal(
          await page.evaluate(() => Boolean(document.querySelector('#add-dialog .snmp-extra-add-form'))),
          false,
          'a disabled Add opened its form',
        );
        // A walk line's Add is the same state with the same words, so no path offers the form.
        await page.click('#add-dialog .snmp-walk');
        await page.waitForSelector('#add-dialog .snmp-oid-row .snmp-add', { timeout: 15000 });
        const lineAdd = await page.$eval('#add-dialog .snmp-oid-row .snmp-add', (button) => ({
          disabled: button.disabled,
          title: button.title,
        }));
        assert.equal(lineAdd.disabled, true, 'a full check still offers Add on a walk line');
        assert.equal(
          lineAdd.title,
          fullAdd.title,
          `a walk line's Add says ${JSON.stringify(lineAdd.title)}, the list's says ${JSON.stringify(fullAdd.title)}`,
        );
        await page.click('#add-dialog .snmp-oid-row .snmp-add', { force: true });
        assert.equal(
          await page.evaluate(() => Boolean(document.querySelector('#add-dialog .snmp-extra-add-form'))),
          false,
          'a walk line opened the form on a full check',
        );
        assert.deepEqual(
          oidRequests.slice(beforeFull),
          [],
          'a full check asked the server for an eleventh reading',
        );
        assert.equal(
          await page.$$eval('#add-dialog .snmp-extra', (rows) => rows.length),
          10,
          'a full check lost a reading',
        );

        // The panel is a snapshot of the check it walked, so a saved check that changes under the
        // open editor takes it away: the address it names is no longer the one checked.
        const moved = await fetch(`${server.base}/api/nodes/${walkId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'snmp', address: '127.0.0.1', port: walkAgent.port + 1 }),
        });
        assert.equal(moved.status, 200, await moved.text());
        await page.waitForFunction(
          () => {
            const out = document.querySelector('#add-dialog .snmp-walk-out');
            return out && out.hidden === true;
          },
          null,
          { timeout: 15000 },
        );
        const back = await fetch(`${server.base}/api/nodes/${walkId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'snmp', address: '127.0.0.1', port: walkAgent.port }),
        });
        assert.equal(back.status, 200, await back.text());

        // The panel names the address it walked, so a form that names another one clears it: a save
        // that keeps the editor open would otherwise leave the old address on screen.
        await page.click('#add-dialog .snmp-walk');
        await page.waitForSelector('#add-dialog .snmp-oid-row .snmp-add', { timeout: 15000 });
        await page.fill('#add-dialog input[name="address"]', '127.0.0.9');
        await page.waitForFunction(
          () => {
            const out = document.querySelector('#add-dialog .snmp-walk-out');
            return out && out.hidden === true;
          },
          null,
          { timeout: 15000 },
        );
        await page.fill('#add-dialog input[name="address"]', '127.0.0.1');

        // The saved type can change under the open editor as well. A check that is no longer SNMP
        // has nothing to walk and no readings to list, so both leave with it, and a check that is
        // SNMP again brings both back. The type select follows too, so a save cannot write back a
        // type the check no longer has.
        const retyped = await fetch(`${server.base}/api/nodes/${walkId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'ping', address: '127.0.0.1' }),
        });
        assert.equal(retyped.status, 200, await retyped.text());
        await page.waitForFunction(
          () => {
            const row = document.querySelector('#add-dialog');
            return row.querySelector('.snmp-walk').hidden && row.querySelector('.snmp-extra-list').hidden;
          },
          null,
          { timeout: 15000 },
        );
        assert.equal(
          await page.$eval('#add-dialog select[name="type"]', (select) => select.value),
          'ping',
          'the select kept a type the saved check no longer has',
        );
        const snmpAgain = await fetch(`${server.base}/api/nodes/${walkId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'snmp', address: '127.0.0.1', port: walkAgent.port }),
        });
        assert.equal(snmpAgain.status, 200, await snmpAgain.text());
        await page.waitForFunction(
          () => {
            const row = document.querySelector('#add-dialog');
            return !row.querySelector('.snmp-walk').hidden && !row.querySelector('.snmp-extra-list').hidden;
          },
          null,
          { timeout: 15000 },
        );
        assert.equal(
          await page.$eval('#add-dialog select[name="type"]', (select) => select.value),
          'snmp',
          'the select did not follow the saved check back to SNMP',
        );

        // A type the operator has just picked belongs to the form: the saved type moves under it,
        // and the select keeps the pick instead of being pulled back.
        await page.selectOption('#add-dialog select[name="type"]', 'dns');
        assert.equal(
          await page.$eval('#add-dialog .snmp-walk', (walk) => walk.hidden),
          true,
          'a form on another type still offered Walk',
        );
        const movedToTcp = await fetch(`${server.base}/api/nodes/${walkId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'tcp', address: '127.0.0.1', port: 22 }),
        });
        assert.equal(movedToTcp.status, 200, await movedToTcp.text());
        await page.waitForFunction(
          (id) => {
            const node = state && state.nodes.find((entry) => entry.id === id);
            return Boolean(node && node.check && node.check.type === 'tcp');
          },
          walkId,
          { timeout: 15000 },
        );
        await page.waitForTimeout(300);
        assert.equal(
          await page.$eval('#add-dialog select[name="type"]', (select) => select.value),
          'dns',
          'the saved type overwrote the one the operator picked',
        );

        const snmpBack = await fetch(`${server.base}/api/nodes/${walkId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'snmp', address: '127.0.0.1', port: walkAgent.port }),
        });
        assert.equal(snmpBack.status, 200, await snmpBack.text());
        await page.selectOption('#add-dialog select[name="type"]', 'snmp');

        await page.click('#add-cancel');
        await page.waitForFunction(() => !document.querySelector('#add-dialog').open, null, {
          timeout: 15000,
        });

        // The ten go back, so the config is the one the steps above left behind. A raw PATCH
        // replaces the whole check, and a body that does not name the map drops it, so a label may
        // be gone before this runs: the reading is taken out of the check either way.
        for (const label of full) {
          const gone = await fetch(`${server.base}/api/nodes/${walkId}/oids/${label}`, {
            method: 'DELETE',
            headers: { 'content-type': 'application/json' },
          });
          assert.ok(
            gone.status === 200 || gone.status === 404,
            `the delete of ${label} answered ${gone.status}: ${await gone.text()}`,
          );
        }
      } finally {
        closeAgents();
      }

      // A page that stops hearing from the server has to say so instead of keeping its last
      // colours as if they were current: the banner names the moment the data is from, the values
      // stay put, the drawing is marked stale, and Retry brings the page back without a reload.
      // The outage is the browser's own offline switch, so the stream is cut the way a server that
      // vanished would cut it; its failed requests are the only console noise this window may add.
      const healthy = await page.evaluate(() => ({
        rows: document.querySelectorAll('#hosts .host-row').length,
        names: document.querySelectorAll('#diagram .node-name').length,
        stale: !document.querySelector('#stale').hidden,
        title: document.title,
        icon: document.querySelector('link[rel="icon"]').getAttribute('href'),
      }));
      assert.equal(healthy.stale, false, 'the page started this check already stale');
      assert.ok(healthy.rows > 0 && healthy.names > 0, 'the page has no values to keep stale');

      const outageStart = errors.length;
      await page.context().setOffline(true);
      // Offline emulation stops new requests but not a frame stream that is already open, so the
      // page's own stream is closed as well: a server that stops talking is what this check is
      // about, and the offline switch keeps the fallback poll from quietly replacing those frames.
      await page.evaluate(() => stream.close());
      await page.waitForSelector('#stale:not([hidden])', { timeout: 40000 });
      const cut = await page.evaluate(() => ({
        text: document.querySelector('#stale-text').textContent,
        mark: document.body.classList.contains('is-stale'),
        rows: document.querySelectorAll('#hosts .host-row').length,
        names: document.querySelectorAll('#diagram .node-name').length,
        updated: document.querySelector('#updated').textContent,
        retry: Boolean(document.querySelector('#stale-retry')),
        title: document.title,
        icon: document.querySelector('link[rel="icon"]').getAttribute('href'),
      }));
      assert.match(
        cut.text,
        /Not updating — showing the last data from \d{1,2}:\d{2}:\d{2}/,
        `the stale banner says ${JSON.stringify(cut.text)}`,
      );
      assert.ok(cut.mark, 'the page went quiet without marking its picture stale');
      assert.equal(cut.rows, healthy.rows, 'the stale page dropped its last values');
      assert.equal(cut.names, healthy.names, 'the stale page dropped its drawing');
      assert.ok(cut.retry, 'the stale page offers no way to ask again');
      assert.equal(cut.title, 'Stale — Netwatch', `the stale tab is titled ${JSON.stringify(cut.title)}`);
      assert.notEqual(cut.icon, healthy.icon, 'the stale tab kept its live favicon');

      // The clock is the page's own claim about how current it is, so it has to stop with the
      // frames: a page that kept ticking it would say the readings were fresh.
      await page.waitForTimeout(2000);
      assert.equal(
        await page.textContent('#updated'),
        cut.updated,
        'the stale page kept ticking a clock it is not feeding',
      );

      await page.context().setOffline(false);

      // A server can also accept the connection and then say nothing. Both halves of Retry are
      // held open here, and the fetch's own deadline is what has to give the button back: the
      // banner is still up because no frame arrived, so the page can ask again.
      const waiting = [];
      const hold = (route) => waiting.push(route);
      await page.route('**/api/state', hold);
      await page.route('**/api/stream', hold);
      await page.click('#stale-retry');
      const retrying = await page.evaluate(() => {
        const button = document.querySelector('#stale-retry');
        return {
          disabled: button.disabled,
          text: button.textContent,
          banner: !document.querySelector('#stale').hidden,
        };
      });
      assert.equal(retrying.text, 'Retrying…', `a retry says ${JSON.stringify(retrying.text)}`);
      assert.equal(retrying.disabled, true, 'the retry button is not disabled while it retries');
      assert.ok(retrying.banner, 'the retry dropped the banner before a frame arrived');

      await page.waitForFunction(
        () => {
          const button = document.querySelector('#stale-retry');
          return !button.disabled && button.textContent === 'Retry';
        },
        null,
        { timeout: 15000 },
      );
      assert.ok(
        await page.evaluate(
          () =>
            !document.querySelector('#stale').hidden &&
            document.body.classList.contains('is-stale'),
        ),
        'the retry that timed out cleared a banner no frame had cleared',
      );

      // The requests held open would otherwise land the moment they are unrouted and make the
      // page look live without a retry. The connecting stream is closed and the held requests are
      // aborted first, so the click below is what has to bring the page back.
      await page.evaluate(() => stream.close());
      await Promise.all(waiting.map((route) => route.abort().catch(() => {})));
      await page.unroute('**/api/state');
      await page.unroute('**/api/stream');
      await page.click('#stale-retry');
      await page.waitForFunction(
        () =>
          document.querySelector('#stale').hidden && !document.body.classList.contains('is-stale'),
        null,
        { timeout: 15000 },
      );
      await page.waitForFunction(
        (before) => document.querySelector('#updated').textContent !== before,
        cut.updated,
        { timeout: 10000 },
      );
      const recoveredTab = await page.evaluate(() => ({
        title: document.title,
        icon: document.querySelector('link[rel="icon"]').getAttribute('href'),
      }));
      assert.equal(
        recoveredTab.title,
        healthy.title,
        `the tab stayed titled ${JSON.stringify(recoveredTab.title)} after recovering`,
      );
      assert.equal(recoveredTab.icon, healthy.icon, 'the recovered tab kept the stale favicon');

      // The first /api/state has the same deadline. A server that accepts the load's connection and
      // never answers must not leave the page stuck before it has drawn the stale banner and its
      // Retry: a second page meets one, and the banner can only appear once boot has given up.
      const stuck = await browser.newPage();
      const stuckErrors = [];
      stuck.on('console', (message) => {
        if (message.type() === 'error') stuckErrors.push(message.text());
      });
      stuck.on('pageerror', (error) => stuckErrors.push(`${error.name}: ${error.message}`));

      const loadWaiting = [];
      const holdLoad = (route) => loadWaiting.push(route);
      await stuck.route('**/api/state', holdLoad);
      await stuck.route('**/api/stream', holdLoad);
      const loadStarted = Date.now();
      await stuck.goto(`${server.base}/`, { waitUntil: 'load' });
      await stuck.waitForSelector('#stale:not([hidden])', { timeout: 15000 });
      const loadedAt = Date.now() - loadStarted;
      const loadCase = await stuck.evaluate(() => ({
        text: document.querySelector('#stale-text').textContent,
        mark: document.body.classList.contains('is-stale'),
        retry: !document.querySelector('#stale-retry').disabled,
        rows: document.querySelectorAll('#hosts .host-row').length,
        updated: document.querySelector('#updated').textContent,
      }));
      assert.match(
        loadCase.text,
        /Not connected — no data has arrived yet/,
        `the load-time banner says ${JSON.stringify(loadCase.text)}`,
      );
      assert.ok(loadCase.mark, 'the page that never loaded a state is not marked stale');
      assert.ok(loadCase.retry, 'the load-time banner cannot be retried');
      assert.equal(loadCase.rows, 0, 'the page drew rows from a state it never received');
      assert.equal(loadCase.updated, '—', 'the load-time page invented a clock reading');
      assert.ok(
        loadedAt >= 7000,
        `the banner appeared after ${loadedAt}ms, before the first fetch had given up`,
      );

      // Boot's stream request was held open as well. Close it and drop the held requests before
      // clicking Retry, so the first state still has to come from that click.
      await stuck.evaluate(() => stream.close());
      await Promise.all(loadWaiting.map((route) => route.abort().catch(() => {})));
      await stuck.unroute('**/api/state');
      await stuck.unroute('**/api/stream');
      await stuck.click('#stale-retry');
      await stuck.waitForFunction(
        () =>
          document.querySelectorAll('#hosts .host-row').length > 0 &&
          document.querySelector('#stale').hidden,
        null,
        { timeout: 15000 },
      );
      assert.deepEqual(
        stuckErrors.filter((text) => !/Failed to load resource|net::ERR_/.test(text)),
        [],
        `the load-time page logged errors that are not its own:\n${stuckErrors.join('\n')}`,
      );
      await stuck.close();

      // The other stale branch: states keep arriving while no check completes. The snapshots are
      // the server's own, with only the check clock held back, so the page has fresh data but no
      // completed check at all — the case that used to format the missing time as the epoch. The
      // stream is cut so the held-back snapshots are the only thing that arrives.
      const silent = await browser.newPage();
      const silentErrors = [];
      silent.on('console', (message) => {
        if (message.type() === 'error') silentErrors.push(message.text());
      });
      silent.on('pageerror', (error) => silentErrors.push(`${error.name}: ${error.message}`));

      await silent.route('**/api/stream', (route) => route.abort());
      await silent.route('**/api/state', async (route) => {
        const response = await route.fetch();
        const snapshot = await response.json();
        snapshot.lastCheckAt = null;
        snapshot.startedAt = snapshot.now - 60000;
        await route.fulfill({
          status: response.status(),
          contentType: 'application/json',
          body: JSON.stringify(snapshot),
        });
      });
      await silent.goto(`${server.base}/`, { waitUntil: 'load' });
      await silent.waitForSelector('#stale:not([hidden])', { timeout: 15000 });
      const checkless = await silent.evaluate(() => ({
        text: document.querySelector('#stale-text').textContent,
        mark: document.body.classList.contains('is-stale'),
        rows: document.querySelectorAll('#hosts .host-row').length,
      }));
      assert.match(
        checkless.text,
        /No check has completed yet — the picture is from when the server started at \d{1,2}:\d{2}:\d{2}/,
        `the checks-silent banner says ${JSON.stringify(checkless.text)}`,
      );
      assert.ok(checkless.mark, 'the checks-silent page is not marked stale');
      assert.ok(checkless.rows > 0, 'the checks-silent page has no values to mark stale');

      // Closing the stream first keeps its abort retries from bringing a real frame in behind the
      // test's back; the retry then fetches an unchecked snapshot and clears the banner.
      await silent.evaluate(() => stream.close());
      await silent.unroute('**/api/state');
      await silent.unroute('**/api/stream');
      await silent.click('#stale-retry');
      await silent.waitForFunction(
        () =>
          document.querySelector('#stale').hidden && !document.body.classList.contains('is-stale'),
        null,
        { timeout: 15000 },
      );
      assert.deepEqual(
        silentErrors.filter((text) => !/Failed to load resource|net::ERR_/.test(text)),
        [],
        `the checks-silent page logged errors that are not its own:\n${silentErrors.join('\n')}`,
      );
      await silent.close();

      // The outage's own failed requests, and nothing else: a page that threw while the network
      // was gone is a real defect the console check below still catches.
      const outageNoise = errors.splice(outageStart);
      assert.ok(
        outageNoise.every((text) => /Failed to load resource|net::ERR_/.test(text)),
        `the outage logged errors that are not its own:\n${outageNoise.join('\n')}`,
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
