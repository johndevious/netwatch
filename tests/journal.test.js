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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('flushes nothing when nothing was saved', () => {
  const journal = new Journal(path.join(os.tmpdir(), 'netwatch-none.json'));
  assert.doesNotThrow(() => journal.flush());
  assert.equal(journal.pending, null);
});
