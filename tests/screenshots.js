'use strict';

// Re-shoots the two dashboard figures in docs/. They are screenshots of this page, so they go
// stale the moment the drawing changes — which is what happened to the sizing: the figures showed
// a diagram scaled to fit its panel after the page stopped doing that. Only a browser can make a
// new one, and the one place a browser is known to run is CI, so the browser job runs this.
//
// A third shot shows a message bar over the page. It is not a docs figure — a bar only appears
// when something happened, so it does not belong in the set of what the dashboard looks like — but
// the bar is the one piece of the page laid out over other things, and it can only be reviewed by
// looking at it, so it is shot here and uploaded with the figures.
//
//   npm i --no-save playwright && npx playwright install chromium
//   node tests/screenshots.js
//
// The page is the shipped demo config, copied to a temp directory so the server writes its journal
// and history there rather than beside network.json in the checkout. The shots land in docs/ as
// 8-bit palette PNGs, because that is the set tests/docs.test.js holds the figures to — a 2x
// truecolour dashboard alone is 285 KB, and the README pulls all five figures over the network.
//
// This is not a test: `node --test` does not match this filename, and the browser job runs it by
// name after the suite has loaded the same page.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { startServer } = require('./harness');

const ROOT = path.join(__dirname, '..');
const DOCS = path.join(ROOT, 'docs');
const ARTIFACTS = path.join(ROOT, 'artifacts');

// How big each figure is: the viewport it is shot at, times SCALE. The dashboard is tall enough
// for the whole demo tree to be drawn at its own size — the figure is about the drawing, and a
// 900px window would show its last row cut off behind the diagram's own scrollbar. The narrow one
// is captured whole, because the point of that figure is how the panels stack.
const FIGURES = [
  { file: 'netwatch-dashboard.png', width: 1440, height: 1000, fullPage: false },
  { file: 'netwatch-narrow.png', width: 540, height: 1000, fullPage: true },
  {
    file: 'netwatch-message.png',
    width: 1440,
    height: 1000,
    fullPage: false,
    dir: ARTIFACTS,
    message: true,
  },
];

// Retina, and the width floor tests/docs.test.js applies: a deviceScaleFactor 1 re-shoot is half
// as wide and looks soft on a display that has the pixels.
const SCALE = 2;

let playwright = null;
try {
  playwright = require('playwright');
} catch {
  // reported by main(), which is the only thing that needs it
}

// The shipped demo config, with its poll interval shortened: the figure has to show sparklines,
// and a sparkline is drawn from up to 36 samples — three minutes of warm-up at the shipped 5 s
// interval, and the same curve at 300 ms.
//
// It is read and parsed here, before startServer() makes its temp directory, so a network.json that
// will not parse fails without leaving a directory behind. The message names the file, because
// JSON.parse reports only a position and this file is read from the checkout while the server it
// starts reads a copy.
function demoConfig() {
  const file = path.join(ROOT, 'network.json');
  try {
    return { ...JSON.parse(fs.readFileSync(file, 'utf8')), pollMs: 300 };
  } catch (err) {
    throw new Error(`${file}: ${err.message}`);
  }
}

// pngquant writes the 8-bit palette PNG the figures ship as. ImageMagick can write one too, and
// the same 2880 px screen came out of it at 388 KB against a 150 KB ceiling: its palette and
// dithering are aimed at photographs, not a flat dark UI. So this is the tool, and its absence is
// an error rather than a figure the README would pull over the network.
function quantize(from, to) {
  const probe = spawnSync('pngquant', ['--version'], { stdio: 'ignore' });
  if (probe.error || probe.status !== 0) {
    throw new Error('pngquant is not on PATH; the figures have to be 8-bit palette PNGs (apt-get install pngquant)');
  }
  const result = spawnSync('pngquant', ['--force', '--strip', '--output', to, from], {
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(
      `pngquant could not write ${path.basename(to)}: ${(result.stderr || '').trim().split('\n').pop()}`,
    );
  }
  // The same two header bytes tests/docs.test.js reads: bit depth and colour type, where 3 is a
  // palette. Checking them here fails the step with the reason instead of the test with a hint.
  const bytes = fs.readFileSync(to);
  if (bytes[0] !== 0x89 || bytes[24] !== 8 || bytes[25] !== 3) {
    throw new Error(
      `pngquant wrote bit depth ${bytes[24]} and colour type ${bytes[25]}, which is not the reviewed 8-bit palette`,
    );
  }
  return fs.statSync(to).size;
}

async function shoot(browser, server, figure) {
  const page = await browser.newPage({
    viewport: { width: figure.width, height: figure.height },
    deviceScaleFactor: SCALE,
  });
  try {
    await page.goto(`${server.base}/`, { waitUntil: 'load' });
    await page.waitForSelector('#diagram .node-name', { timeout: 15000 });
    // The figure is of a dashboard that has something to show, so it waits on the page rather
    // than on a clock: a real sparkline drawn from the samples arriving at the interval set above
    // (~10 s on the first page, and the second inherits the history), and no host offline — the
    // demo takes nas-01 down for 22 s out of every 120, and a figure of the README's dashboard
    // should not be the one chance in five that caught it.
    await page.waitForFunction(
      () => {
        const lines = [...document.querySelectorAll('#diagram .spark-line')];
        const down = document.querySelectorAll('#diagram .node.st-offline').length;
        return down === 0 && lines.some((line) => (line.getAttribute('d') || '').length > 200);
      },
      null,
      { timeout: 60000 },
    );
    // A bar only exists once something has happened to the page, so the message shot asks for one
    // the way an operator does: the header's Reload config, whose report is the bar it leaves.
    if (figure.message) {
      await page.click('#reload-config');
      await page.waitForSelector('#reload-msg:not([hidden])', { timeout: 15000 });
    }
    await page.evaluate(() => document.fonts.ready);
    const shot = path.join(server.dir, figure.file);
    // animations: disabled stops the dash flow and the status pulse at a fixed frame, so two shots
    // of the same code are comparable instead of landing mid-animation.
    await page.screenshot({
      path: shot,
      fullPage: figure.fullPage,
      animations: 'disabled',
      caret: 'hide',
    });
    // Quantized into the temp directory, not into docs/: nothing in the checkout changes until
    // every figure has been shot and quantized, see install().
    const palette = path.join(server.dir, `palette-${figure.file}`);
    return {
      file: figure.file,
      dir: figure.dir || DOCS,
      path: palette,
      bytes: quantize(shot, palette),
      width: figure.width * SCALE,
      height: figure.fullPage ? 'the whole page' : `${figure.height * SCALE} px tall`,
    };
  } finally {
    await page.close();
  }
}

// Puts a finished figure into docs/, through a staged file in the same directory so the rename is
// atomic: a reader of docs/ never sees half a PNG, and a run that failed on the second figure
// never leaves a new dashboard beside the old narrow page.
function install(shot) {
  fs.mkdirSync(shot.dir, { recursive: true });
  const staged = path.join(shot.dir, `.${shot.file}.staged`);
  fs.copyFileSync(shot.path, staged);
  fs.renameSync(staged, path.join(shot.dir, shot.file));
}

async function main() {
  if (!playwright) {
    throw new Error(
      'playwright is not installed: npm i --no-save playwright && npx playwright install chromium',
    );
  }
  const server = await startServer({ prefix: 'netwatch-figures-', config: demoConfig() });
  let browser;
  try {
    browser = await playwright.chromium.launch({
      // Chromium's sandbox refuses to start as root, which is how a runner often runs.
      args: process.getuid?.() === 0 ? ['--no-sandbox'] : [],
    });
    const shots = [];
    for (const figure of FIGURES) shots.push(await shoot(browser, server, figure));
    // Every figure is in hand, so the checkout may change now — both of them, together.
    for (const shot of shots) {
      install(shot);
      console.log(
        `${path.relative(ROOT, path.join(shot.dir, shot.file))}: ${shot.width} px wide, ` +
          `${shot.height} — ${Math.round(shot.bytes / 1024)} KB`,
      );
    }
  } finally {
    // The server stops even if closing the browser throws: a live child keeps this process alive
    // past the end of the step, which is a stall with no log line in it.
    try {
      if (browser) await browser.close();
    } finally {
      await server.stop();
      fs.rmSync(server.dir, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error(`screenshots: ${err.message}`);
  process.exit(1);
});
