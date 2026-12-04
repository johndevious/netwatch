'use strict';

// The dashboard is one static page and one script, and nothing in CI ever loads them: there is no
// browser here and no jsdom. These are the failures that stay invisible until someone opens the
// page — a syntax error in app.js, and a lookup for an element the markup no longer has, which
// throws on the first line of the script and leaves a blank page. Both are checked against the
// files themselves rather than a rendered document.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');

// The lookups that land on the static document, one pattern per call shape, with the id in the
// second capture. `$` is the page's own shortcut for getElementById. Class and dataset selectors
// are not here on purpose: they point at elements the script builds itself.
const LOOKUPS = [
  /\$\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
  /getElementById\(\s*(['"])([^'"]+)\1\s*\)/g,
  /querySelector(?:All)?\(\s*(['"])#([^'"]+)\1\s*\)/g,
];

const pageIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
const looked = new Set(
  LOOKUPS.flatMap((pattern) => [...app.matchAll(pattern)].map((match) => match[2])),
);

// A dataset key is a data-* hook. The page hands out none of its own, so every key the script
// reads has to be one it also writes: a rename on one side of that pair silently disables a row
// action (edit, mute, delete) with no error until someone clicks it.
const readHooks = new Set([...app.matchAll(/\.dataset\.([A-Za-z][A-Za-z0-9]*)/g)].map((match) => match[1]));
const writtenHooks = new Set(
  [...app.matchAll(/\.dataset\.([A-Za-z][A-Za-z0-9]*)\s*=(?!=)/g)].map((match) => match[1]),
);

test('app.js compiles', () => {
  assert.doesNotThrow(() => new vm.Script(app, { filename: 'public/app.js' }));
});

test('the page loads the script these tests read', () => {
  assert.match(html, /<script[^>]+src=['"]\/app\.js/);
});

test('every id app.js looks up is in the page', () => {
  // Only this side can collapse silently: a pattern that stopped matching would leave nothing to
  // compare and the test would pass while proving nothing. The page's own ids need no floor — miss
  // those and every id below shows up as missing.
  assert.ok(looked.size > 20, `app.js should look up the page's ids, found ${looked.size}`);

  assert.deepEqual([...looked].filter((id) => !pageIds.has(id)).sort(), []);
});

test('every data hook app.js reads is one it writes', () => {
  assert.ok(readHooks.size > 0, 'app.js should read at least one dataset key');

  assert.deepEqual([...readHooks].filter((key) => !writtenHooks.has(key)).sort(), []);
});

// A dialog is only as good as the route behind it, and a renamed route leaves the page dead
// with no error until someone clicks the button. Every path the page sends — literal or the
// fixed part of a template — has to be a path server.js still matches, which it can only do as
// a quoted string.
const sentPaths = new Set(
  [...app.matchAll(/(['"`])(\/api\/[^'"`]*?)(?=\$\{|\1)/g)].map((match) =>
    match[2].replace(/\?.*$/, '').replace(/\/$/, ''),
  ),
);
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

test('every path the page sends is one the server routes', () => {
  assert.ok(sentPaths.size >= 10, `app.js should send its dialogs somewhere, found ${sentPaths.size}`);

  assert.deepEqual(
    [...sentPaths].filter((sent) => !server.includes(`'${sent}'`)).sort(),
    [],
  );
});
