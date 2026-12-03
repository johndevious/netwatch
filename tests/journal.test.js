'use strict';

// Checks complete far more often than the journal needs to be written, so a save is coalesced
// into one write: the file is behind for a moment, and flush() is what a shutdown and an
// upgrade use to catch it up.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { Journal } = require('../lib/journal');

test('coalesces saves into one write, and flush writes the newest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netwatch-journal-'));
  const file = path.join(dir, 'journal.json');
  const journal = new Journal(file);
  try {
    journal.save({ n: 1 });
    journal.save({ n: 2 });
    assert.equal(fs.existsSync(file), false, 'nothing is written while the timer is pending');

    journal.flush();
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { n: 2 });
    assert.equal(journal.pending, null);
    assert.ok(journal.status.lastSavedAt, 'a write that worked says when it worked');
    assert.equal(journal.status.lastError, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A full disk or a /data volume that did not mount turns every save into a stderr line inside a
// container nobody reads. The failure has to be readable from the state the dashboard shows.
test('keeps the reason a write failed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netwatch-journal-'));
  // A regular file where the journal's directory should be: creating the parent fails with
  // ENOTDIR whoever the test runs as, which a chmod could not promise root would honour.
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'not a directory');
  const journal = new Journal(path.join(blocker, 'journal.json'));
  try {
    journal.save({ n: 1 });
    journal.flush();
    assert.equal(journal.status.lastSavedAt, null);
    assert.match(journal.status.lastError, /EEXIST|ENOTDIR/);
    assert.ok(journal.status.lastErrorAt > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('flushes nothing when nothing was saved', () => {
  const journal = new Journal(path.join(os.tmpdir(), 'netwatch-none.json'));
  assert.doesNotThrow(() => journal.flush());
  assert.equal(journal.pending, null);
});
