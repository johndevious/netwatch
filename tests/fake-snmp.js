'use strict';

// A fake SNMP agent on loopback, shared by the checkers' own tests and the CLI walk, which must
// see the output a user sees. It encodes and decodes BER itself rather than borrowing
// lib/snmp.js: a bug shared by both sides would answer its own question.

const dgram = require('node:dgram');

function berLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  for (let value = length; value > 0; value = Math.floor(value / 256)) bytes.unshift(value & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function ber(tag, body) {
  return Buffer.concat([Buffer.from([tag]), berLength(body.length), body]);
}

function unsignedBytes(value) {
  const bytes = [value & 0xff];
  for (let rest = Math.floor(value / 256); rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest & 0xff);
  return Buffer.from(bytes);
}

function berInteger(value) {
  const bytes = unsignedBytes(value);
  if (bytes[0] & 0x80) return ber(0x02, Buffer.concat([Buffer.from([0]), bytes]));
  return ber(0x02, bytes);
}

function berOid(text) {
  const parts = text.split('.').map(Number);
  const bytes = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    const chunk = [part & 0x7f];
    for (let rest = Math.floor(part / 128); rest > 0; rest = Math.floor(rest / 128)) {
      chunk.unshift((rest & 0x7f) | 0x80);
    }
    bytes.push(...chunk);
  }
  return ber(0x06, Buffer.from(bytes));
}

function readTlv(buffer, offset) {
  const tag = buffer[offset];
  let length = buffer[offset + 1];
  let header = 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let index = 0; index < count; index += 1) length = length * 256 + buffer[offset + 2 + index];
    header += count;
  }
  return { tag, start: offset + header, end: offset + header + length };
}

function childrenOf(buffer, node) {
  const nodes = [];
  for (let offset = node.start; offset < node.end; ) {
    const child = readTlv(buffer, offset);
    nodes.push(child);
    offset = child.end;
  }
  return nodes;
}

function unsignedOf(buffer, node) {
  let value = 0;
  for (let index = node.start; index < node.end; index += 1) value = value * 256 + buffer[index];
  return value;
}

function oidOf(buffer, node) {
  const parts = [Math.floor(buffer[node.start] / 40), buffer[node.start] % 40];
  let value = 0;
  for (let index = node.start + 1; index < node.end; index += 1) {
    value = value * 128 + (buffer[index] & 0x7f);
    if (!(buffer[index] & 0x80)) {
      parts.push(value);
      value = 0;
    }
  }
  return parts.join('.');
}

// What the client actually put on the wire: version, community, request id, the PDU tag and the
// OIDs it asked for, so the fake answers those and a wrong request cannot pass.
function parseGetRequest(message) {
  const root = readTlv(message, 0);
  const [version, community, pdu] = childrenOf(message, root);
  const [requestId, , , varbinds] = childrenOf(message, pdu);
  return {
    type: pdu.tag,
    version: unsignedOf(message, version),
    community: message.subarray(community.start, community.end).toString('utf8'),
    requestId: unsignedOf(message, requestId),
    oids: childrenOf(message, varbinds).map((varbind) => oidOf(message, childrenOf(message, varbind)[0])),
  };
}

// The envelope both replies share: the version, community and request id of the request, with the
// varbinds under a GetResponse PDU.
function response(request, varbinds, errorStatus = 0) {
  const pdu = ber(
    0xa2,
    Buffer.concat([
      berInteger(request.requestId),
      berInteger(errorStatus),
      berInteger(0),
      ber(0x30, Buffer.concat(varbinds)),
    ]),
  );
  return ber(0x30, Buffer.concat([berInteger(request.version), ber(0x04, Buffer.from(request.community)), pdu]));
}

// The answer to a GET: `values` maps an asked OID to its encoded value, and an OID that is not
// there answers noSuchObject.
function getResponse(request, values, errorStatus = 0) {
  const varbinds = request.oids.map((oid) =>
    ber(0x30, Buffer.concat([berOid(oid), values[oid] || ber(0x80, Buffer.alloc(0))])),
  );
  return response(request, varbinds, errorStatus);
}

// A GETNEXT reply names the object after the one asked for, so this cannot reuse getResponse.
function nextInTable(request, objects, root) {
  const asked = request.oids[0];
  let index = -1;
  if (asked === root) index = 0;
  else {
    const at = objects.findIndex(([oid]) => oid === asked);
    if (at >= 0) index = at + 1;
  }
  const next = index >= 0 ? objects[index] : undefined;
  const varbind = next
    ? ber(0x30, Buffer.concat([berOid(next[0]), next[1]]))
    : ber(0x30, Buffer.concat([berOid(asked), ber(0x82, Buffer.alloc(0))]));
  return response(request, [varbind]);
}

// The agents a suite opened, so a test that spawns a process leaves no socket holding it open.
const opened = [];

function closeAgents() {
  for (const socket of opened.splice(0)) {
    try {
      socket.close();
    } catch {
      // already closed
    }
  }
}

// A UDP agent in this process; `reply` returns the bytes to answer with, or null to stay quiet.
// `delayMs` holds each answer back, which is how a slow agent is tested.
function fakeAgent(reply, delayMs = 0) {
  const socket = dgram.createSocket('udp4');
  const requests = [];
  let closed = false;
  socket.on('close', () => {
    closed = true;
  });
  socket.on('message', (message, from) => {
    let request;
    try {
      request = parseGetRequest(message);
    } catch {
      return;
    }
    requests.push(request);
    const response = reply(request);
    if (!response) return;
    // A reply still pending when the suite closes the socket would throw on send.
    if (delayMs) setTimeout(() => !closed && socket.send(response, from.port, from.address), delayMs);
    else socket.send(response, from.port, from.address);
  });

  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => {
      opened.push(socket);
      resolve({ port: socket.address().port, requests });
    });
  });
}

module.exports = { ber, berOid, unsignedBytes, fakeAgent, getResponse, nextInTable, closeAgents };
