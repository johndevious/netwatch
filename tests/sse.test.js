'use strict';

// A snapshot is the whole state, so a client that cannot keep up only needs the latest one:
// while its socket is full nothing is queued per client, and the missed frame is written when
// the socket drains. One stalled tab must not grow the server's memory.

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');

const { SseHub } = require('../lib/sse');

class FakeResponse {
  constructor() {
    this.writes = [];
    this.attempts = 0;
    this.full = false;
    this.drains = [];
    this.closed = false;
  }

  write(frame) {
    this.attempts += 1;
    if (this.full) return false;
    this.writes.push(frame);
    return true;
  }

  once(event, handler) {
    if (event === 'drain') this.drains.push(handler);
  }

  drain() {
    this.full = false;
    const handlers = this.drains.splice(0);
    for (const handler of handlers) handler();
  }
}

describe('the snapshot stream', () => {
  test('writes while there is room', () => {
    const hub = new SseHub();
    const client = new FakeResponse();
    hub.add(client);

    hub.send('one');
    hub.send('two');

    assert.deepEqual(client.writes, ['one', 'two']);
    assert.equal(hub.size, 1);
  });

  test('a full socket skips frames and catches up on the newest', () => {
    const hub = new SseHub();
    const client = new FakeResponse();
    hub.add(client);

    client.full = true;
    hub.send('one');
    hub.send('two');
    hub.send('three');

    assert.deepEqual(client.writes, [], 'nothing was queued while the socket was full');
    assert.equal(client.attempts, 1, 'a full socket is not tried again until it drains');
    client.drain();
    assert.deepEqual(client.writes, ['three'], 'only the newest snapshot is written');
  });

  test('a drained socket that is filling again is written to as usual', () => {
    const hub = new SseHub();
    const client = new FakeResponse();
    hub.add(client);

    client.full = true;
    hub.send('one');
    client.drain();
    hub.send('two');

    assert.deepEqual(client.writes, ['one', 'two']);
  });

  test('a heartbeat does not rearm a full socket, and a write that throws drops the client', () => {
    const hub = new SseHub();
    const client = new FakeResponse();
    hub.add(client);

    client.full = true;
    hub.send('one');
    hub.ping(': ping\n\n');
    assert.equal(client.drains.length, 1, 'one drain handler, not one per frame');

    const broken = new FakeResponse();
    broken.write = () => {
      throw new Error('gone');
    };
    hub.add(broken);
    hub.send('two');
    assert.equal(hub.size, 1, 'a client whose socket threw is dropped');
  });
});
