'use strict';

// Re-shoots the two dashboard figures in docs/. They are screenshots of this page, so they go
// stale the moment the drawing changes — which is what happened to the sizing: the figures showed
// a diagram scaled to fit its panel after the page stopped doing that. Only a browser can make a
// new one, and the one place a browser is known to run is CI, so the browser job runs this.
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

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DOCS = path.join(ROOT, 'docs');

// How big each figure is: the viewport it is shot at, times SCALE. The dashboard is tall enough
// for the whole demo tree to be drawn at its own size — the figure is about the drawing, and a
// 900px window would show its last row cut off behind the diagram's own scrollbar. The narrow one
// is captured whole, because the point of that figure is how the panels stack.
const FIGURES = [
  { file: 'netwatch-dashboard.png', width: 1440, height: 1000, fullPage: false },
  { file: 'netwatch-narrow.png', width: 540, height: 1000, fullPage: true },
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

// The shipped demo config, copied with its poll interval shortened. The figure has to show
// sparklines, and a sparkline is drawn from up to 36 samples: at the shipped 5 s interval that is
// three minutes of warm-up, and the curve is the same shape at 300 ms.
function demoConfig(dir) {
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'network.json'), 'utf8'));
  const file = path.join(dir, 'network.json');
  fs.writeFileSync(file, `${JSON.stringify({ ...config, pollMs: 300 }, null, 2)}\n`);
  return file;
}

async function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netwatch-figures-'));
  const configPath = demoConfig(dir);
  const journalPath = path.join(dir, 'journal.json');

  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      CONFIG: configPath,
      JOURNAL: journalPath,
      // Pinned, not inherited: MODE outranks the config file (server.js applies it after reading
      // one), so a shell with MODE=live exported would have the figures shot while every address
      // in network.json was really probed. The figures are of the demo, always.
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
  const staged = path.join(DOCS, `.${shot.file}.staged`);
  fs.copyFileSync(shot.path, staged);
  fs.renameSync(staged, path.join(DOCS, shot.file));
}

async function main() {
  if (!playwright) {
    throw new Error(
      'playwright is not installed: npm i --no-save playwright && npx playwright install chromium',
    );
  }
  const server = await startServer();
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
        `docs/${shot.file}: ${shot.width} px wide, ${shot.height} — ${Math.round(shot.bytes / 1024)} KB`,
      );
    }
  } finally {
    if (browser) await browser.close();
    await server.stop();
    fs.rmSync(server.dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`screenshots: ${err.message}`);
  process.exit(1);
});
