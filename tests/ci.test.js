'use strict';

// A check that stops being run is worse than no check: it reads green. Two suites need this guard
// because `node --test` does not carry them on its own — the browser one skips without Playwright,
// and the systemd one needs a container — so nothing but the job that invokes them, the script
// itself and the README that names them keeps them alive.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, test } = require('node:test');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

describe('the checks that need more than node --test run in CI', () => {
  const workflow = read('.github/workflows/test.yml');
  const readme = read('README.md');

  test('the dashboard is loaded in a browser', () => {
    assert.match(
      workflow,
      // Reporter flags may come and go; the suite being on the command line may not.
      /node --test .*tests\/browser\.test\.js/,
      'no CI step runs tests/browser.test.js',
    );
    assert.match(
      workflow,
      /NETWATCH_BROWSER: required/,
      'the browser job would go green having skipped the suite it was added for',
    );
    assert.match(
      workflow,
      /npm install --no-save playwright/,
      'the browser job never installs playwright, so the suite would skip',
    );
    assert.match(
      workflow,
      /! grep -q 'SKIP' \/tmp\/browser\.log/,
      'the browser job would pass on a suite that skipped itself',
    );
    // The install is the network-bound half of this job, and it has stalled long enough for the
    // job's own timeout to cancel it — which reports that something took the whole ceiling and nothing
    // about what. Each install command has to carry a deadline of its own so the log is printed.
    assert.match(
      workflow,
      /timeout \d+ npm install --no-save playwright/,
      'a stalled playwright install would be cancelled with no log to read',
    );
    assert.match(
      workflow,
      /timeout -k \d+ \d+ npx playwright install --with-deps chromium/,
      'the browser download has no deadline, so a stall reads as a cancelled job',
    );
    assert.match(readme, /tests\/browser\.test\.js/, 'the README does not name the browser suite');
  });

  test('the unit is booted under real systemd', () => {
    assert.match(workflow, /tests\/systemd\.test\.sh/, 'no CI step boots the unit');
    const script = read('tests/systemd.test.sh');
    assert.match(
      script,
      /systemd-analyze verify/,
      'the systemd suite never runs systemd-analyze verify',
    );
    // ExecReload is the one line verify can only read: a unit whose reload command is not there
    // passes that check and fails the operator, so the reload itself has to be run.
    assert.match(script, /systemctl reload/, 'the systemd suite never reloads the unit it installed');
    // The two writes the sandbox decides, so a script that boots the unit and only waits for it
    // cannot pass for having tested it.
    assert.match(script, /systemd-check\.js add/, 'the systemd suite never saves anything');
    assert.match(script, /netwatch\.journal\.json/, 'the systemd suite never looks at the journal');
    assert.match(readme, /tests\/systemd\.test\.sh/, 'the README does not name the systemd suite');
  });

  // Playwright lives in one CI job and nowhere else: netwatch installs nothing to run, and a
  // devDependency here would be the first step away from that.
  test('playwright stays out of the project', () => {
    const pkg = JSON.parse(read('package.json'));
    assert.equal(pkg.dependencies, undefined, 'package.json has grown a runtime dependency');
    assert.equal(pkg.devDependencies, undefined, 'package.json has grown a dev dependency');
  });
});
