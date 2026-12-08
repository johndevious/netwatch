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

// The repository the README tells people to clone is the one a release tag is cut from. Both forms
// of clone URL count: the README used the SSH one while the repository was private, and a clone
// line is the only place it names the repository.
function repository(readme) {
  const match =
    readme.match(/git@github\.com:([\w.-]+)\/([\w.-]+)\.git/) ||
    readme.match(/https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?=[\s"'`]|$)/);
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

// The tag is built from the git tag, and one `#v` is the whole difference between `:1.1.8` and
// `:v1.1.8` — a name that exists and one that does not. Reading the expression is the only way
// to know which the job pushes: comparing the README to package.json alone cannot see it.
function publishedTagRule(workflow) {
  const step = workflow.slice(workflow.indexOf('Publish the image'));
  const match = step.match(/--tag "\$image:\$\{GITHUB_REF_NAME(#v)?\}"/);
  assert.ok(match, 'the publish step tags the image from GITHUB_REF_NAME');
  return { stripsV: Boolean(match[1]) };
}

test('the README pulls the tag the release publishes', () => {
  const readme = read('README.md');
  const version = JSON.parse(read('package.json')).version;
  const expected = publishedTagRule(read('.github/workflows/test.yml')).stripsV
    ? version
    : `v${version}`;
  const pull = dockerSection(readme).match(/docker pull (ghcr\.io\/[^\s:]+):([^\s`]+)/);
  assert.ok(pull, 'the Docker section shows a pull with a version');

  assert.equal(
    pull[2],
    expected,
    `the publish job pushes :${expected}, but the README pulls :${pull[2]}`,
  );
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

// The release path is one build, tested and then published. A second `docker build` before the
// checks, or a `latest` pushed with the build, would quietly test something other than what a
// host pulls — the failure this file exists to catch, one step further out.
test('a tag publishes one build, and the checks run on that build', () => {
  const workflow = read('.github/workflows/test.yml');
  const at = (needle) => {
    const index = workflow.indexOf(needle);
    assert.ok(index >= 0, `the workflow no longer contains "${needle}"`);
    return index;
  };

  const publish = at('Publish the image');
  const ping = at('ping carries cap_net_raw and answers');
  const gate = at('The pushed image pulls without credentials');
  const latest = at('Point latest at the tested tag');

  assert.ok(publish < ping, 'the tag build has to happen before the checks that judge it');
  assert.ok(ping < gate, 'the anonymous pull check runs after the checks that judge the build');

  // The amd64 entry of the index is what every other check runs on, so the arm64 half needs a
  // step of its own — before the gate, so a broken arm64 image keeps latest where it is.
  const arm64 = at('The arm64 image runs under emulation');
  assert.ok(arm64 < gate, 'the arm64 run happens before the gate, not after latest has moved');
  const arm64Step = workflow.slice(arm64, gate);
  assert.match(
    arm64Step,
    /docker run --rm --platform linux\/arm64/,
    'the arm64 image is run, not just pulled',
  );
  assert.match(arm64Step, /-p 127\.0\.0\.1::3000/, 'and started the way the amd64 check is');
  assert.match(
    arm64Step,
    /node -p process\.arch/,
    'the run has to prove it is the arm64 build rather than the amd64 one pulled by mistake',
  );
  // The gate has to come first, not last: when it ran after `latest` moved, a release that could
  // not be pulled anonymously still left latest pointing at it, which is the one tag a host
  // follows without reading a version. This ordering is the whole fix, so it is asserted.
  assert.ok(
    gate < latest,
    'latest must not move until the tag it names has passed the anonymous pull check — otherwise ' +
      'a failed check still leaves latest published',
  );

  // Moving the pointer is also where the pointer gets asked the same question, since nothing
  // above has looked at `latest` itself. The step ends where the release entry is asserted, so a
  // later step cannot satisfy any of this.
  const releaseAssertion = workflow.indexOf('releases/latest names this tag');
  const latestStep = workflow.slice(latest, releaseAssertion < 0 ? undefined : releaseAssertion);
  assert.match(
    latestStep,
    /imagetools create --tag "\$image:latest"/,
    'the step after the gate is the one that moves latest',
  );
  assert.match(
    latestStep,
    /manifests\/\$\{name\}/,
    'the step that moves latest asks the registry about latest, anonymously',
  );
  assert.match(
    latestStep,
    /"amd64", "arm64"/,
    'and checks that both architectures are behind the pointer a plain pull follows',
  );

  // The plain build is the branch path only, so a tag never builds twice.
  const branchBuild = workflow.slice(at('Build the image'), publish);
  assert.match(
    branchBuild,
    /if: \$\{\{ !startsWith\(github\.ref, 'refs\/tags\/v'\) \}\}/,
    'Build the image must be skipped on a tag, or the checks may run on a second build',
  );

  // What the checks run on is the amd64 image pulled back out of the published index.
  const published = workflow.slice(publish, ping);
  assert.match(published, /docker pull --platform linux\/amd64/, 'the checks run on the published amd64 image');
  assert.match(
    published,
    /docker tag "\$image:\$\{GITHUB_REF_NAME#v\}" netwatch/,
    'that image is what the check steps run as netwatch',
  );
  assert.doesNotMatch(
    published,
    /--tag "\$image:latest"/,
    'latest is created after the checks, not pushed with the build',
  );
});

// A release is two halves — the tag's images and the GitHub release entry that names it — and both
// can be missing while the other looks finished. 1.1.9 shipped with its image published and pullable
// while `releases/latest` still named 1.1.8, so every `--latest` install fetched the release before
// it; later, `latest` answered 200 while still carrying 1.1.8's images. Each is asserted by the tag
// run now, and this holds both assertions in the workflow.
test('a tag run asserts both halves of a release', () => {
  const workflow = read('.github/workflows/test.yml');
  const pointerAt = workflow.indexOf('Point latest at the tested tag');
  const releaseAt = workflow.indexOf('releases/latest names this tag');
  assert.ok(pointerAt >= 0, 'the workflow no longer moves latest');
  assert.ok(
    releaseAt > pointerAt,
    'the release entry is asserted after the image and the pointer: an entry naming an image that ' +
      'is not there breaks a pull, while an image waiting on its entry is only unannounced',
  );

  const pointer = workflow.slice(pointerAt, releaseAt);
  assert.ok(
    pointer.indexOf('/releases/latest') < pointer.indexOf('imagetools create'),
    'the pointer is moved only after the newest release is read: a job re-run for an older tag ' +
      'must not take latest back to it, and comparing the pointer with that tag cannot catch it, ' +
      'because the two agreeing says nothing about which is newer',
  );
  assert.match(
    pointer,
    /\/releases\/tags\/\$\{GITHUB_REF_NAME\}/,
    "the step that may move latest reads the tag's own release: a tag still waiting on its entry " +
      'moves the pointer, and one whose release exists and is not what releases/latest names does not',
  );
  assert.match(
    pointer,
    /for name in latest "\$\{GITHUB_REF_NAME#v\}"/,
    'and reads the images behind the version tag it should be carrying',
  );
  assert.match(
    pointer,
    /latest\[arch\] !== tag\[arch\]/,
    'and compares the images behind the two names, not just whether an answer came back: latest ' +
      'answered 200 while it still carried the previous release',
  );

  const release = workflow.slice(releaseAt);
  assert.match(
    release,
    /if: startsWith\(github\.ref, 'refs\/tags\/v'\)/,
    'the release entry is asserted on a tag only: a branch push has no release that could name it',
  );
  assert.match(
    release,
    /\/releases\/tags\/\$\{GITHUB_REF_NAME\}/,
    'the tag has a release entry of its own, rather than only some release being newest',
  );
  assert.match(release, /\/releases\/latest/, 'and releases/latest, which is the endpoint --latest reads');
  assert.match(release, /draft \? "a draft"/, 'a draft is named as such, since latest never returns one');
  assert.match(release, /prerelease \? "a prerelease"/, 'and so is a prerelease');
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
