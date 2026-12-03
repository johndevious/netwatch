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
    // What the last write did. A full disk or a volume that did not mount turns every save into
    // a stderr line inside a container nobody reads, so the outcome is kept where the dashboard
    // can report it instead of the history quietly stopping.
    this.lastSavedAt = null;
    this.lastError = null;
    this.lastErrorAt = null;
  }

  get status() {
    return {
      lastSavedAt: this.lastSavedAt,
      lastError: this.lastError,
      lastErrorAt: this.lastErrorAt,
    };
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
      // A fresh temp file is written with the process umask and the rename carries that mode over,
      // which would quietly undo an operator's chmod on every save. The journal keeps the mode it
      // has; one that does not exist yet starts readable by the service account and its group.
      const existing = fs.statSync(this.file, { throwIfNoEntry: false });
      const mode = existing ? existing.mode & 0o777 : 0o640;
      fs.writeFileSync(this.tempFile, `${JSON.stringify(data)}\n`, { mode });
      fs.chmodSync(this.tempFile, mode);
      fs.renameSync(this.tempFile, this.file);
      this.lastSavedAt = Date.now();
      this.lastError = null;
      this.lastErrorAt = null;
    } catch (err) {
      this.lastError = err.code ? `${err.code}: ${err.message}` : err.message;
      this.lastErrorAt = Date.now();
      console.error(`netwatch: could not write journal (${err.message})`);
    }
  }
}

module.exports = { Journal };
