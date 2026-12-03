'use strict';

// A full snapshot follows every change, so a client that cannot keep up needs only the latest
// one. While its socket is full nothing is queued per client: the missed snapshot is written
// when the socket drains, so one stalled tab cannot grow the server's memory.
class SseHub {
  constructor() {
    this.clients = new Map();
    this.latest = '';
  }

  get size() {
    return this.clients.size;
  }

  add(res) {
    this.clients.set(res, { armed: false, waiting: false });
  }

  remove(res) {
    this.clients.delete(res);
  }

  // A frame is a snapshot, not a delta: a client that missed one needs the newest, not both.
  send(frame) {
    this.latest = frame;
    for (const [res, client] of this.clients) {
      if (client.armed && client.waiting) continue;
      this.write(res, client, frame);
    }
  }

  // A heartbeat goes nowhere while the socket is full; the drain below catches the state up.
  ping(frame) {
    for (const [res, client] of this.clients) {
      if (client.armed) continue;
      this.write(res, client, frame);
    }
  }

  write(res, client, frame) {
    let accepted;
    try {
      accepted = res.write(frame);
    } catch {
      this.clients.delete(res);
      return;
    }
    if (accepted) {
      client.waiting = false;
      return;
    }

    client.waiting = true;
    if (client.armed) return;
    client.armed = true;
    res.once('drain', () => {
      client.armed = false;
      if (!client.waiting) return;
      client.waiting = false;
      try {
        res.write(this.latest);
      } catch {
        this.clients.delete(res);
      }
    });
  }
}

module.exports = { SseHub };
