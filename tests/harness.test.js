'use strict';

// The sandboxless retry runs only in a container that cannot sandbox, and no CI job is one: the
// browser job launches with the sandbox and means it. So the branch is driven here through a fake
// Playwright — what the launcher decides, not what a real browser does, which tests/browser.test.js
// covers. Playwright is never installed, so this suite is part of plain `npm test`.

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');

const { launchChromium } = require('./harness');

// The launcher takes a browser through exactly these three calls; a stand-in that answers them is
// the whole browser this suite needs.
const page = { goto: async () => {}, close: async () => {} };

// The reason a host without a working sandbox gives, so a failure here reads like the real one.
const REFUSED = 'Running as root without --no-sandbox is not supported';

// `refuse` answers whether launch number n fails, which is all three cases below vary.
function fakePlaywright(launches, refuse) {
  return {
    chromium: {
      launch: async (options) => {
        launches.push(options);
        if (refuse(launches.length)) throw new Error(REFUSED);
        return { newPage: async () => page, close: async () => {} };
      },
    },
  };
}

// The switch is read at each launch, so a test sets it for itself and puts back whatever the shell
// had: a developer running with the opt-in exported still gets the default path tested.
function useFallback(t, value) {
  const saved = process.env.NETWATCH_BROWSER_SANDBOX;
  if (value === undefined) delete process.env.NETWATCH_BROWSER_SANDBOX;
  else process.env.NETWATCH_BROWSER_SANDBOX = value;
  t.after(() => {
    if (saved === undefined) delete process.env.NETWATCH_BROWSER_SANDBOX;
    else process.env.NETWATCH_BROWSER_SANDBOX = saved;
  });
}

// The dropped sandbox is logged with its reason. Capture that so a passing run stays quiet, and the
// retry test can read what it said.
function captureLog(t) {
  const lines = [];
  const log = console.log;
  console.log = (line) => lines.push(line);
  t.after(() => {
    console.log = log;
  });
  return lines;
}

describe('the browser launch', () => {
  test('a refused sandbox fails the check and is not retried', async (t) => {
    useFallback(t, undefined);
    const launches = [];
    const playwright = fakePlaywright(launches, () => true);

    await assert.rejects(launchChromium(playwright), { message: REFUSED });
    assert.deepEqual(launches, [{ args: [] }]);
  });

  test('with the opt-in, one refusal is retried once without the sandbox', async (t) => {
    useFallback(t, 'fallback');
    const lines = captureLog(t);
    const launches = [];
    const playwright = fakePlaywright(launches, (attempt) => attempt === 1);

    await launchChromium(playwright);

    assert.deepEqual(launches, [{ args: [] }, { args: ['--no-sandbox'] }]);
    assert.equal(lines.length, 1, 'the dropped sandbox is logged once');
    assert.match(lines[0], /retrying it without one/);
    assert.ok(lines[0].includes(REFUSED), 'the log carries the reason the sandbox was dropped');
  });

  test('a retry that also fails throws its error and launches nothing more', async (t) => {
    useFallback(t, 'fallback');
    captureLog(t);
    const launches = [];
    const playwright = fakePlaywright(launches, () => true);

    await assert.rejects(launchChromium(playwright), { message: REFUSED });
    assert.deepEqual(launches, [{ args: [] }, { args: ['--no-sandbox'] }]);
  });
});
