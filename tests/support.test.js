'use strict';

// The supported Node range is claimed in four places — the CI matrix, package.json engines,
// the README and the Dockerfile base — and nothing else makes them agree. The matrix is the
// source of truth: it is the only claim that runs code, so a line that leaves it has stopped
// being tested whatever the other three still say.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, test } = require('node:test');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

// One matrix shape is supported, `node: [22, 24]`, so a reflowed workflow fails here loudly
// instead of passing on a matrix this file failed to read.
function matrixVersions() {
  const match = /^\s*node:\s*\[([^\]]*)\]/m.exec(read('.github/workflows/test.yml'));
  assert.ok(match, 'no `node: [...]` matrix found in .github/workflows/test.yml');
  const entries = match[1].split(',').map((entry) => entry.trim());
  assert.ok(
    entries.every((entry) => /^\d+$/.test(entry)),
    `the CI matrix is not a list of majors: [${match[1]}]`,
  );
  return entries.map(Number);
}

function dockerfileTag() {
  const match = /^FROM\s+node:(\S+)/m.exec(read('Dockerfile'));
  assert.ok(match, 'no `FROM node:<tag>` line in the Dockerfile');
  return { tag: match[1], major: Number((/^(\d+)/.exec(match[1]) || [])[1]) };
}

describe('the supported Node range is claimed consistently', () => {
  test('engines and the README agree with the oldest line the matrix tests', () => {
    const floor = Math.min(...matrixVersions());

    const { engines } = JSON.parse(read('package.json'));
    const range = engines && engines.node;
    assert.equal(typeof range, 'string', 'package.json has no engines.node');
    assert.equal(
      Number((/^[^\d]*(\d+)/.exec(range) || [])[1]),
      floor,
      `engines.node says "${range}", but the oldest line the matrix tests is ${floor} — ` +
        'raise the floor or add the untested line back to the matrix',
    );

    const claims = [...read('README.md').matchAll(/Node (\d+)\+/g)].map((match) => Number(match[1]));
    assert.ok(claims.length > 0, 'the README never states a "Node <major>+" floor');
    assert.ok(
      claims.every((major) => major === floor),
      `the README claims Node ${claims.join('/')}+, but the matrix starts at ${floor} — ` +
        'it should not promise a line the suite stopped testing',
    );
  });

  test('the image and its README line agree with the newest line the matrix tests', () => {
    const versions = matrixVersions();
    const top = Math.max(...versions);
    const { tag, major } = dockerfileTag();

    assert.equal(
      major,
      top,
      `the Dockerfile builds on node:${tag}, but the newest matrix line is ${top} — ` +
        'the image would ship a runtime the suite never runs against, or waste a newer one',
    );
    assert.ok(
      read('README.md').includes(`node:${tag}`),
      `the README should name the base image as node:${tag}, the tag the Dockerfile uses, ` +
        'so the documented build is the one that was tested',
    );
  });
});
