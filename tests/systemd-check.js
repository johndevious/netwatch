'use strict';

// Runs inside the systemd container from tests/systemd.test.sh, where the one tool that is
// certainly there is the node the unit itself executes — the test does not want a curl in the
// image that a host would not have. Two questions, one per step:
//
//   state  when the journal was last written, each host's name and status, and the title of the
//          config in use — which is what a reload has to change
//   add    whether a dashboard save (POST /api/nodes) is accepted
//
// It prints one compact JSON line (or the HTTP status for add), so the shell can assert on it
// without a JSON parser on the runner.

const base = `http://127.0.0.1:${process.env.PORT || 3000}`;

async function state() {
  const res = await fetch(`${base}/api/state`);
  if (!res.ok) throw new Error(`/api/state answered ${res.status}`);
  const body = await res.json();
  // savedAt is the one field that proves the journal reached the disk, and null here means it did
  // not — a missing journal block is printed as null too, so the shell cannot pass by finding
  // nothing to check.
  process.stdout.write(
    `${JSON.stringify({
      savedAt: body.journal ? body.journal.lastSavedAt : null,
      title: body.title ?? null,
      nodes: (body.nodes || []).map((node) => ({ name: node.name, status: node.status })),
    })}\n`,
  );
}

async function add() {
  const res = await fetch(`${base}/api/nodes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'ci-switch', kind: 'switch', detail: 'added by the systemd test' }),
  });
  process.stdout.write(`${res.status}\n`);
  if (!res.ok) process.stdout.write(`${await res.text()}\n`);
}

const steps = { state, add };
const step = process.argv[2];
if (!steps[step]) {
  console.error(`unknown step: ${step}`);
  process.exit(2);
}
steps[step]().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
