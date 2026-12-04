'use strict';
// A release builds one image for linux/amd64 and linux/arm64, and the base is pinned by digest
// so the same Dockerfile keeps building the same image. A digest can still be one architecture:
// pinning the amd64 manifest of node:26-trixie-slim instead of the index it belongs to leaves a
// file that builds fine on an amd64 runner, and fails the arm64 half of the next tag minutes in
// — after the release is cut and while the image job is the only thing standing between here
// and a push. This asks the registry which architectures the pin actually carries.
//
// It needs the registry, so it runs as a step beside the build in the workflow rather than in
// npm test, whose checks stay on loopback. The offline half of the same guard — that the base
// is pinned by digest at all — is in tests/support.test.js.

const fs = require('node:fs');
const path = require('node:path');

// An index is what a multi-architecture pin looks like; the manifest types are accepted so a
// single-architecture pin is told apart from a registry error instead of reading as an index
// with no platforms.
const ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const REQUIRED = ['amd64', 'arm64'];

// `node:26-trixie-slim@sha256:…` is Docker Hub's library/node; anything with a dot or a port in
// its first segment names its own registry. A digest is required: tag-only pins move.
function parseBase(line, file) {
  const [name, digest] = line.split('@');
  if (!/^sha256:[0-9a-f]{64}$/.test(digest || '')) {
    throw new Error(
      `${file}: \`FROM ${line}\` is not pinned by digest, so the architectures it carries ` +
        'cannot be checked and the base can move under a release',
    );
  }
  const first = name.split('/')[0];
  // A colon in the first segment is a port (`host:5000/img`) or the tag (`node:26-trixie-slim`),
  // which is not a host — only a dot, a port, or localhost names a registry.
  const host = first === 'localhost' || first.includes('.') || /:\d+$/.test(first) ? first : 'docker.io';
  let repo = host === 'docker.io' ? name : name.slice(host.length + 1);
  if (host === 'docker.io' && !repo.includes('/')) repo = `library/${repo}`;
  repo = repo.replace(/:[^/:]+$/, '');
  return { name, digest, host, repo };
}

async function json(url, token) {
  const headers = { accept: ACCEPT };
  if (token) headers.authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(url, { headers });
  } catch (err) {
    throw new Error(`could not reach ${url}: ${err.message || err.code || err}`);
  }
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

async function architectures(base) {
  // Docker Hub authenticates at auth.docker.io and serves at registry-1; other registries do
  // both at their own host, which is where ghcr.io answers.
  const authHost = base.host === 'docker.io' ? 'https://auth.docker.io' : `https://${base.host}`;
  const registry = base.host === 'docker.io' ? 'registry-1.docker.io' : base.host;
  const service = base.host === 'docker.io' ? 'registry.docker.io' : base.host;

  const token = await json(
    `${authHost}/token?service=${service}&scope=repository:${base.repo}:pull`,
  );
  if (token.status !== 200 || !token.body || !token.body.token) {
    throw new Error(
      `registry ${registry} refused an anonymous token for ${base.repo} with HTTP ${token.status}`,
    );
  }

  const manifest = await json(
    `https://${registry}/v2/${base.repo}/manifests/${base.digest}`,
    token.body.token,
  );
  if (manifest.status !== 200 || !manifest.body) {
    throw new Error(
      `${base.repo}@${base.digest} answered HTTP ${manifest.status} to a manifest request — ` +
        'the pinned digest is gone, or it was pinned from another registry',
    );
  }
  if (!Array.isArray(manifest.body.manifests)) {
    throw new Error(
      `${base.name}@${base.digest} is a single-architecture manifest, not an index: on an amd64 ` +
        'runner it builds, and the arm64 half of a tag build fails with no image for the platform',
    );
  }
  return manifest.body.manifests
    .map((m) => m && m.platform && m.platform.architecture)
    .filter((a) => a && a !== 'unknown');
}

async function main() {
  const file = path.join(__dirname, '..', 'Dockerfile');
  const dockerfile = fs.readFileSync(file, 'utf8');
  const pins = dockerfile
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^FROM\s/i.test(line))
    .map((line) => line.replace(/^FROM\s+/i, '').split(/\s+AS\s+/i)[0].trim())
    // A multi-stage build's later `FROM build` names an earlier stage, not an image.
    .filter((line) => !/^\$\{?[a-z_]+\}?$/i.test(line));

  if (pins.length === 0) throw new Error(`${file} has no FROM line`);

  for (const line of pins) {
    const base = parseBase(line, file);
    const found = await architectures(base);
    const missing = REQUIRED.filter((arch) => !found.includes(arch));
    if (missing.length) {
      throw new Error(
        `${base.name}@${base.digest} carries ${found.join(', ') || 'no known architectures'}, ` +
          `not ${missing.join(' and ')}: a tag build would fail on ${missing.join(' and ')}`,
      );
    }
    console.log(`${base.name}@${base.digest} carries ${found.join(', ')}`);
  }
}

main().catch((err) => {
  console.error(`::error::${err.message}`);
  process.exit(1);
});
