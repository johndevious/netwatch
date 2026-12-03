'use strict';

// The publish job and the README each name the image, and the two drifted once: 1.1.6 was
// pushed as ghcr.io/<owner>/<repo>/netwatch while the README pulled ghcr.io/<owner>/<repo>,
// and an anonymous pull of the wrong name answers 401 just like a private package does, so
// nothing noticed until the package list was read. These tests compare the names the way the
// job builds one, and name both sides when they disagree.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

// The repository the README tells people to clone is the one a release tag is cut from.
function repository(readme) {
  const match = readme.match(/git@github\.com:([\w.-]+)\/([\w.-]+)\.git/);
  assert.ok(match, 'the README names the repository to clone');
  return `${match[1]}/${match[2]}`;
}

// The name the publish step pushes, built from GITHUB_REPOSITORY exactly as the job builds it.
function pushedImage(workflow, repo) {
  const step = workflow.slice(workflow.indexOf('Publish the image'));
  const match = step.match(/image="(ghcr\.io\/\$\{GITHUB_REPOSITORY,,\}[^"]*)"/);
  assert.ok(match, 'the publish step names the image from GITHUB_REPOSITORY');
  return match[1].replace('${GITHUB_REPOSITORY,,}', repo.toLowerCase());
}

function dockerSection(readme) {
  const heading = '## Run in Docker';
  const start = readme.indexOf(heading);
  assert.ok(start >= 0, 'the README has a Run in Docker section');
  const section = readme.slice(start + heading.length);
  const end = section.indexOf('\n## ');
  return end < 0 ? section : section.slice(0, end);
}

function imageRefs(section) {
  return [...section.matchAll(/ghcr\.io\/[A-Za-z0-9._/-]+(?::[A-Za-z0-9._-]+)?/g)].map(
    (match) => match[0],
  );
}

test('the README pulls the image the publish job pushes', () => {
  const readme = read('README.md');
  const image = pushedImage(read('.github/workflows/test.yml'), repository(readme));
  const pull = dockerSection(readme).match(/docker pull (ghcr\.io\/[^\s:]+)/);
  assert.ok(pull, 'the Docker section shows a pull');
  assert.equal(pull[1], image, `the publish job pushes ${image}, but the README pulls ${pull[1]}`);
});

test('the README pulls the version package.json ships', () => {
  const readme = read('README.md');
  const version = JSON.parse(read('package.json')).version;
  const pull = dockerSection(readme).match(/docker pull (ghcr\.io\/[^\s:]+):([^\s`]+)/);
  assert.ok(pull, 'the Docker section shows a pull with a version');
  assert.equal(
    pull[2],
    version,
    `the README pulls ${pull[1]}:${pull[2]}, but package.json is ${version}`,
  );
});

test('the other images the Docker section names are releases of that same one', () => {
  const readme = read('README.md');
  const image = pushedImage(read('.github/workflows/test.yml'), repository(readme));
  const refs = imageRefs(dockerSection(readme));
  assert.ok(refs.length, 'the Docker section names an image');

  for (const ref of refs) {
    assert.ok(
      ref === image || ref.startsWith(`${image}:`) || ref.startsWith(`${image}/`),
      `${ref} is neither ${image} nor a path under it`,
    );
  }
  // An older release keeps the deeper path it was actually published to, so the pull line for
  // it cannot be "fixed" to a name that has nothing behind it.
  assert.ok(
    refs.some((ref) => ref.startsWith(`${image}/`)),
    `the Docker section no longer names the path an older release was published to under ${image}/`,
  );
});
