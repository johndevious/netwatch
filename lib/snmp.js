'use strict';

// Minimal SNMP v1/v2c GET client: just enough BER to read a few scalar OIDs.
const dgram = require('node:dgram');

const TAG = {
  INTEGER: 0x02,
  OCTET_STRING: 0x04,
  NULL: 0x05,
  OID: 0x06,
  TIMETICKS: 0x43,
  NO_SUCH_OBJECT: 0x80,
  NO_SUCH_INSTANCE: 0x81,
  END_OF_MIB_VIEW: 0x82,
  SEQUENCE: 0x30,
  GET_REQUEST: 0xa0,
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

function buildRequest({ community, version, oids, requestId }) {
  const varbinds = Buffer.concat(
    oids.map((oid) =>
      tlv(TAG.SEQUENCE, Buffer.concat([encodeOid(oid), tlv(TAG.NULL, Buffer.alloc(0))])),
    ),
  );
  const pdu = tlv(
    TAG.GET_REQUEST,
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

// Only the types a GET on sysUpTime/sysName can return.
function decodeValue(buffer, node) {
  switch (node.tag) {
    case TAG.OCTET_STRING:
      return buffer.subarray(node.start, node.end).toString('utf8').replace(/\0+$/, '');
    case TAG.TIMETICKS:
      return decodeUnsigned(buffer, node);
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

function snmpGet({ host, port, community, version = '2c', oids, timeoutMs }) {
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
      payload = buildRequest({ community, version, oids, requestId });
    } catch (err) {
      finish({ ok: false, error: err.message });
      return;
    }

    socket.send(payload, port, host, (err) => {
      if (err) finish({ ok: false, error: SOCKET_ERRORS[err.code] || err.message || 'send failed' });
    });
  });
}

module.exports = { snmpGet };
