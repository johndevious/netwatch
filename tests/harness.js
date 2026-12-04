'use strict';

// The demo server the two browser-side checks start: tests/browser.test.js loads the dashboard on
// one, tests/screenshots.js shoots the figures from one. It lives here because the two copies
// drifted — one pinned MODE and the other did not, and MODE outranks the config file, so a shell
// with MODE=live exported had the figures shot while every address in network.json was really
// probed. There is one copy now, and it pins MODE.
//
// This is the shipped server run as a child process on a free port: neither check adds anything to
// the project it starts.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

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

// `config` is the object written as the temp directory's network.json, and it is serialized before
// that directory exists: a config that cannot be written leaves nothing behind. A caller that
// reads its config from a file parses it before calling in, for the same reason — a network.json
// that will not parse should not cost a directory in /tmp that nothing will clean up.
//
// The directory belongs to the caller from the return value on, including its removal. A start that
// fails — a port it could not take, a server that dies on the config, one that never answers —
// removes its own, since the caller never got the path to remove.
async function startServer({ prefix, config }) {
  // Serialized before anything is created, so a config that cannot be written leaves nothing.
  const text = `${JSON.stringify(config, null, 2)}\n`;
  let dir = null;
  let child = null;
  // Everything below can fail — no free port, no room in /tmp, a server that dies on the config —
  // and a start that fails takes its directory with it, because the caller never got the path to
  // remove, and a process that did come up goes down before the directory does.
  try {
    const port = await freePort();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const configPath = path.join(dir, 'network.json');
    fs.writeFileSync(configPath, text);
    const journalPath = path.join(dir, 'journal.json');

    child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: ROOT,
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(port),
        CONFIG: configPath,
        JOURNAL: journalPath,
        // Pinned, not inherited: server.js applies MODE after reading the config file, so a shell
        // with MODE=live exported would have both checks talking to real addresses. Demo always.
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
      // A server that has exited — a config it will not load, a port it could not take — has already
      // said why: report that now, instead of waiting out a deadline for a process that is gone.
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`the server exited before it answered /api/state:\n${output}`);
      }
      try {
        // The deadline has to bound a single request too, or a server that accepts the connection
        // and then says nothing holds this loop past it.
        const res = await fetch(`${base}/api/state`, { signal: AbortSignal.timeout(5000) });
        if (res.ok) {
          return {
            base,
            dir,
            // The file the page's own saves go to, so a save can be asserted on disk rather than
            // in the page that claims it.
            configPath,
            // Resolves once the process is gone, not when the signal is sent: it writes its journal
            // on the way out, and removing the directory under a live writer leaves it non-empty.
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
    throw new Error(`the server never answered /api/state:\n${output}`);
  } catch (err) {
    if (child) child.kill('SIGKILL');
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

module.exports = { startServer };
