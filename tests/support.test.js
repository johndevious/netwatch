'use strict';

// The supported Node range is claimed in five places — the CI matrix, package.json engines, the
// README, install.sh's node check and the Dockerfile base — and nothing else makes them agree.
// The matrix is the source of truth: it is the only claim that runs code, so a line that leaves
// it has stopped being tested whatever the other four still say.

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

// The base is pinned by digest as well as tag, so the tag is what may move to a new Node line
// and the digest is what keeps a cut version building the same image.
function dockerfileTag() {
  const match = /^FROM\s+node:(\S+)/m.exec(read('Dockerfile'));
  assert.ok(match, 'no `FROM node:<tag>` line in the Dockerfile');
  const [tag, digest = ''] = match[1].split('@');
  return { tag, digest, major: Number((/^(\d+)/.exec(tag) || [])[1]) };
}

// install.sh refuses to run on anything older than its floor, so its comparison is a fifth claim
// about the supported range — and the first one an operator meets, because it runs before the
// app does.
function installFloor() {
  const script = read('install.sh');
  const match = /"\$\{version%%\.\*\}"\s+-ge\s+(\d+)/.exec(script);
  assert.ok(match, 'no `${version%%.*}` -ge <major> node check found in install.sh');
  const compared = Number(match[1]);
  const messages = [...script.matchAll(/needs Node (\d+) or newer/g)].map((entry) => Number(entry[1]));
  assert.ok(messages.length > 0, 'install.sh never says which Node version it needs');
  assert.ok(
    messages.every((major) => major === compared),
    `install.sh compares against ${compared} but tells the operator "needs Node ` +
      `${messages.join('/')} or newer"`,
  );
  return compared;
}

describe('the supported Node range is claimed consistently', () => {
  test('engines, the README and install.sh agree with the oldest line the matrix tests', () => {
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

    const installed = installFloor();
    assert.equal(
      installed,
      floor,
      `install.sh refuses anything older than ${installed}, but the oldest line the matrix ` +
        `tests is ${floor} — raise its floor or add the untested line back to the matrix`,
    );
  });

  test('the image and its README line agree with the newest line the matrix tests', () => {
    const versions = matrixVersions();
    const top = Math.max(...versions);
    const { tag, digest, major } = dockerfileTag();

    assert.equal(
      digest.startsWith('sha256:') && digest.length === 71,
      true,
      'the Dockerfile base should be pinned by digest, or a tag cut today rebuilds differently tomorrow',
    );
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
