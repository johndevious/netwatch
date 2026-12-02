'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SAVE_DELAY_MS = 5000;

// Debounced JSON file so frequent checks do not rewrite the disk on every poll.
class Journal {
  constructor(file) {
    this.file = file;
    this.tempFile = `${file}.tmp`;
    this.pending = null;
    this.timer = null;
  }

  load() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.error(`netwatch: ignoring unreadable journal (${err.message})`);
      }
      return null;
    }
  }

  save(data) {
    this.pending = data;
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), SAVE_DELAY_MS);
    this.timer.unref();
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.pending) return;

    const data = this.pending;
    this.pending = null;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.tempFile, `${JSON.stringify(data)}\n`);
      fs.renameSync(this.tempFile, this.file);
    } catch (err) {
      console.error(`netwatch: could not write journal (${err.message})`);
    }
  }
}

module.exports = { Journal };
