'use strict';

// Minimal SNMP v1/v2c GET client: just enough BER to read a few scalar OIDs.
const dgram = require('node:dgram');

const TAG = {
  INTEGER: 0x02,
  OCTET_STRING: 0x04,
  NULL: 0x05,
  OID: 0x06,
  IP_ADDRESS: 0x40,
  COUNTER: 0x41,
  GAUGE: 0x42,
  TIMETICKS: 0x43,
  COUNTER64: 0x46,
  NO_SUCH_OBJECT: 0x80,
  NO_SUCH_INSTANCE: 0x81,
  END_OF_MIB_VIEW: 0x82,
  SEQUENCE: 0x30,
  GET_REQUEST: 0xa0,
  GET_NEXT_REQUEST: 0xa1,
  GET_RESPONSE: 0xa2,
};

const SOCKET_ERRORS = {
  EACCES: 'permission denied',
  EHOSTUNREACH: 'host unreachable',
  ENETUNREACH: 'network unreachable',
  ENOTFOUND: 'host not found',
  EAI_AGAIN: 'DNS lookup failed',
};

function encodeLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let value = length;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, value) {
  return Buffer.concat([Buffer.from([tag]), encodeLength(value.length), value]);
}

function encodeInteger(value) {
  if (value === 0) return tlv(TAG.INTEGER, Buffer.from([0]));
  const bytes = [];
  let remaining = value;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining = Math.floor(remaining / 256);
  }
  if (bytes[0] & 0x80) bytes.unshift(0);
  return tlv(TAG.INTEGER, Buffer.from(bytes));
}

function encodeOid(text) {
  const parts = String(text).split('.').map(Number);
  if (parts.length < 2 || parts.some((part) => !Number.isInteger(part) || part < 0)) {
    throw new Error(`invalid OID: ${text}`);
  }

  const bytes = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    const chunk = [part & 0x7f];
    let remaining = Math.floor(part / 128);
    while (remaining > 0) {
      chunk.unshift((remaining & 0x7f) | 0x80);
      remaining = Math.floor(remaining / 128);
    }
    bytes.push(...chunk);
  }
  return tlv(TAG.OID, Buffer.from(bytes));
}

function buildRequest({ community, version, oids, requestId, tag = TAG.GET_REQUEST }) {
  const varbinds = Buffer.concat(
    oids.map((oid) =>
      tlv(TAG.SEQUENCE, Buffer.concat([encodeOid(oid), tlv(TAG.NULL, Buffer.alloc(0))])),
    ),
  );
  const pdu = tlv(
    tag,
    Buffer.concat([encodeInteger(requestId), encodeInteger(0), encodeInteger(0), tlv(TAG.SEQUENCE, varbinds)]),
  );
  const message = Buffer.concat([
    encodeInteger(version === '1' ? 0 : 1),
    tlv(TAG.OCTET_STRING, Buffer.from(community, 'utf8')),
    pdu,
  ]);
  return tlv(TAG.SEQUENCE, message);
}

function readTlv(buffer, offset) {
  if (offset + 2 > buffer.length) throw new Error('truncated message');
  const tag = buffer[offset];
  let length = buffer[offset + 1];
  let header = 2;

  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 4 || offset + 2 + count > buffer.length) throw new Error('bad length');
    length = 0;
    for (let index = 0; index < count; index += 1) {
      length = length * 256 + buffer[offset + 2 + index];
    }
    header += count;
  }

  const start = offset + header;
  const end = start + length;
  if (end > buffer.length) throw new Error('truncated value');
  return { tag, start, end };
}

function children(buffer, node) {
  const nodes = [];
  let offset = node.start;
  while (offset < node.end) {
    const child = readTlv(buffer, offset);
    nodes.push(child);
    offset = child.end;
  }
  return nodes;
}

function decodeUnsigned(buffer, node) {
  let value = 0;
  for (let index = node.start; index < node.end; index += 1) value = value * 256 + buffer[index];
  return value;
}

function decodeOid(buffer, node) {
  if (node.end <= node.start) return '';
  const parts = [Math.floor(buffer[node.start] / 40), buffer[node.start] % 40];
  let value = 0;
  for (let index = node.start + 1; index < node.end; index += 1) {
    const byte = buffer[index];
    value = value * 128 + (byte & 0x7f);
    if (!(byte & 0x80)) {
      parts.push(value);
      value = 0;
    }
  }
  return parts.join('.');
}

function decodeSigned(buffer, node) {
  const value = decodeUnsigned(buffer, node);
  const bits = (node.end - node.start) * 8;
  return bits && buffer[node.start] & 0x80 ? value - 2 ** bits : value;
}

// A 64-bit counter passes 2^53 on any busy link, so it is read as a BigInt: rounding it would
// print a number the agent did not send.
function decodeBig(buffer, node) {
  let value = 0n;
  for (let index = node.start; index < node.end; index += 1) value = value * 256n + BigInt(buffer[index]);
  return value;
}

// A string is text unless it does not decode back to its own bytes or carries control bytes other
// than a line break: ifPhysAddress and friends are binary, and printing those as a name would
// invent one. Binary comes back as { hex }, so the caller can show it as such.
function decodeString(buffer, node) {
  const raw = buffer.subarray(node.start, node.end);
  const text = raw.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(raw) || /[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    return { hex: raw.toString('hex') };
  }
  return text.replace(/\0+$/, '');
}

// The value types a GET or a walk can meet. Anything else is shown as hex rather than guessed at,
// because a walk's job is to say what the agent holds, not to drop what this client does not know.
function decodeValue(buffer, node) {
  switch (node.tag) {
    case TAG.INTEGER:
      return decodeSigned(buffer, node);
    case TAG.OCTET_STRING:
      return decodeString(buffer, node);
    case TAG.OID:
      return decodeOid(buffer, node);
    case TAG.IP_ADDRESS:
      return node.end - node.start === 4
        ? [...buffer.subarray(node.start, node.end)].join('.')
        : buffer.subarray(node.start, node.end).toString('hex');
    case TAG.COUNTER:
    case TAG.GAUGE:
    case TAG.TIMETICKS:
      return decodeUnsigned(buffer, node);
    case TAG.COUNTER64:
      return decodeBig(buffer, node);
    case TAG.NULL:
    case TAG.NO_SUCH_OBJECT:
    case TAG.NO_SUCH_INSTANCE:
    case TAG.END_OF_MIB_VIEW:
      return null;
    default:
      return buffer.subarray(node.start, node.end).toString('hex');
  }
}

function decodeResponse(buffer) {
  const root = readTlv(buffer, 0);
  if (root.tag !== TAG.SEQUENCE) throw new Error('not an SNMP message');

  const [, , pduNode] = children(buffer, root);
  if (!pduNode || pduNode.tag !== TAG.GET_RESPONSE) throw new Error('not a GetResponse');

  const [requestIdNode, errorNode, , varbindListNode] = children(buffer, pduNode);
  if (!varbindListNode) throw new Error('missing varbinds');

  const values = {};
  for (const varbind of children(buffer, varbindListNode)) {
    const [oidNode, valueNode] = children(buffer, varbind);
    if (!oidNode || !valueNode) throw new Error('bad varbind');
    values[decodeOid(buffer, oidNode)] = decodeValue(buffer, valueNode);
  }

  return {
    requestId: requestIdNode ? decodeUnsigned(buffer, requestIdNode) : null,
    errorStatus: errorNode ? decodeUnsigned(buffer, errorNode) : 0,
    values,
  };
}

// One request and its answer over a fresh UDP socket. `tag` is the PDU a walk sends to ask for the
// object after one; a GET is the default, and the only other caller is snmpWalk below.
function snmpGet({ host, port, community = 'public', version = '2c', oids, timeoutMs, tag = TAG.GET_REQUEST }) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const requestId = Math.floor(Math.random() * 0x7fffffff);
    let settled = false;
    const started = process.hrtime.bigint();

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        /* already closed */
      }
      resolve(result);
    };

    const timer = setTimeout(() => finish({ ok: false, error: 'no SNMP response (timed out)' }), timeoutMs);

    socket.on('message', (message) => {
      let response;
      try {
        response = decodeResponse(message);
      } catch (err) {
        finish({ ok: false, error: `bad SNMP response: ${err.message}` });
        return;
      }
      if (response.requestId != null && response.requestId !== requestId) return;
      if (response.errorStatus) {
        finish({ ok: false, error: `SNMP error status ${response.errorStatus}` });
        return;
      }
      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
      finish({ ok: true, latency: Math.round(elapsed * 10) / 10, values: response.values });
    });

    socket.on('error', (err) =>
      finish({ ok: false, error: SOCKET_ERRORS[err.code] || err.message || 'socket error' }),
    );

    let payload;
    try {
      payload = buildRequest({ community, version, oids, requestId, tag });
    } catch (err) {
      finish({ ok: false, error: err.message });
      return;
    }

    socket.send(payload, port, host, (err) => {
      if (err) finish({ ok: false, error: SOCKET_ERRORS[err.code] || err.message || 'send failed' });
    });
  });
}

const WALK_ROOT = '1.3.6.1.2.1';
const WALK_LIMIT = 100;
// Extra OIDs ride in the same GET as the three fixed ones; more than this can overflow a small
// agent's reply, and a card hover does not need a table.
const MAX_EXTRA_OIDS = 10;

// The one-line text a page can show for an OID value: text as sent, binary with its prefix, and
// counters in full. A null value (noSuchObject) has no text.
function valueText(value) {
  if (value == null) return null;
  const text = typeof value === 'object' ? `0x${value.hex}` : String(value);
  // A walk line and a hover line are one line each, so a value cannot carry a break into them.
  return text.replace(/\s+/g, ' ').trim();
}

// A GETNEXT walk: ask for the object after the last one, and repeat until the agent leaves the
// subtree, reports the end of its view, or the list reaches its cap. The cap matters — a switch
// answers a full interface table — and this is a list to pick from, not a poll path. `budgetMs`
// bounds the whole walk, so an agent that answers each object slowly cannot hold the caller past
// it; a request also gets no longer than what the budget has left.
async function snmpWalk({
  host,
  port,
  community,
  version = '2c',
  root = WALK_ROOT,
  timeoutMs,
  maxOids = WALK_LIMIT,
  budgetMs,
}) {
  const prefix = `${root}.`;
  const stop = budgetMs == null ? null : Date.now() + budgetMs;
  const objects = [];
  let cursor = root;
  for (;;) {
    const left = stop === null ? null : stop - Date.now();
    if (left !== null && left <= 0) return { ok: false, error: 'the walk took too long' };
    const step = await snmpGet({
      host,
      port,
      community,
      version,
      oids: [cursor],
      // Without a timeout of its own, a request gets the time the budget has left.
      timeoutMs: left === null ? timeoutMs : Math.min(timeoutMs ?? left, left),
      tag: TAG.GET_NEXT_REQUEST,
    });
    if (!step.ok) return { ok: false, error: step.error };

    const [entry] = Object.entries(step.values);
    if (!entry) break;
    const [oid, value] = entry;
    // Null is the end of the view or an object that is not there: either way, nothing more.
    if (value === null) break;
    if (oid !== root && !oid.startsWith(prefix)) break;
    // An agent that answers with the object it was asked for would loop forever.
    if (oid === cursor) break;
    if (objects.length === maxOids) return { ok: true, objects, truncated: true };
    objects.push({ oid, value });
    cursor = oid;
  }
  return { ok: true, objects, truncated: false };
}

module.exports = { snmpGet, snmpWalk, WALK_ROOT, MAX_EXTRA_OIDS, valueText };
