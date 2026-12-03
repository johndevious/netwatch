'use strict';

// The SMTP client against a fake server: what goes down the wire, what a rejected address does,
// and the one failure that must never be retried into a second copy of the alert.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { afterEach, describe, test } = require('node:test');

const { readEmailSettings, sendMail } = require('../lib/smtp');
const { smtpServer } = require('./fake-smtp');

// A self-signed certificate for 127.0.0.1, made for this suite and valid for ten years. It is a
// fixture, not a secret: it authenticates nothing outside these tests.
const tlsFiles = {
  key: fs.readFileSync(path.join(__dirname, 'fixtures', 'smtp-key.pem')),
  cert: fs.readFileSync(path.join(__dirname, 'fixtures', 'smtp-cert.pem')),
};

const opened = [];
const openedServer = async (options) => {
  const server = await smtpServer(options);
  opened.push(server);
  return server;
};

afterEach(async () => {
  for (const server of opened.splice(0)) await server.close();
});

const settingsFor = (server, overrides = {}) => ({
  host: '127.0.0.1',
  port: server.port,
  tls: 'none',
  from: 'netwatch@lab.test',
  to: ['ops@lab.test'],
  user: '',
  password: '',
  ...overrides,
});

const mail = {
  subject: '[Netwatch] nas-01 is down',
  // A body line that begins with a dot is what tells dot-stuffing apart from pass-through.
  text: 'nas-01 is not responding — connection refused\n.address 192.168.1.20',
};

describe('smtp client', () => {
  test('sends one message to a loopback relay', async () => {
    const server = await openedServer();
    const result = await sendMail(settingsFor(server), mail);

    assert.deepEqual(result, { ok: true, status: 250, rejected: [] });
    assert.equal(server.received.length, 1);
    const [sent] = server.received;
    assert.equal(sent.mailFrom, 'netwatch@lab.test');
    assert.deepEqual(sent.rcpts, ['ops@lab.test']);
    assert.equal(sent.auth, null, 'no sign-in is attempted without a user');

    const [head, body] = sent.message.split('\r\n\r\n');
    assert.match(head, /^From: Netwatch <netwatch@lab\.test>\r\n/);
    assert.match(head, /\r\nTo: ops@lab\.test\r\n/);
    assert.match(head, /\r\nSubject: \[Netwatch\] nas-01 is down\r\n/);
    assert.match(head, /\r\nMessage-ID: <[0-9a-f-]+@lab\.test>\r\n/);
    assert.match(head, /\r\nDate: .+\r\n/);
    assert.match(head, /\r\nContent-Type: text\/plain; charset=utf-8\r\n/);
    // The em dash is UTF-8 over 8bit, and the leading dot is doubled so it cannot end the DATA.
    assert.equal(body, 'nas-01 is not responding — connection refused\r\n..address 192.168.1.20');
  });

  test('encodes a subject that is not plain ASCII', async () => {
    const server = await openedServer();
    await sendMail(settingsFor(server), { subject: '[Netwatch] café is down', text: 'x' });

    const [head] = server.received[0].message.split('\r\n\r\n');
    assert.match(head, /Subject: =\?UTF-8\?B\?/);
    const encoded = /Subject: =\?UTF-8\?B\?([^?]+)\?=/.exec(head)[1];
    assert.equal(Buffer.from(encoded, 'base64').toString('utf8'), '[Netwatch] café is down');
  });

  test('signs in with AUTH PLAIN', async () => {
    const server = await openedServer({ auth: true });
    const result = await sendMail(settingsFor(server, { user: 'netwatch', password: 'swordfish' }), mail);

    assert.equal(result.ok, true, result.error);
    assert.deepEqual(server.connections[0].auth, {
      mechanism: 'PLAIN',
      user: 'netwatch',
      password: 'swordfish',
    });
  });

  test('falls back to AUTH LOGIN, one field at a time', async () => {
    const server = await openedServer({ auth: true, mechanisms: 'LOGIN' });
    const result = await sendMail(settingsFor(server, { user: 'netwatch', password: 'swordfish' }), mail);

    assert.equal(result.ok, true, result.error);
    assert.equal(server.connections[0].user, 'netwatch');
    assert.equal(server.connections[0].password, 'swordfish');
  });

  test('reports a rejected sign-in without repeating the password', async () => {
    const server = await openedServer({ auth: true, authRejects: true });
    const result = await sendMail(settingsFor(server, { user: 'netwatch', password: 'swordfish' }), mail);

    assert.equal(result.ok, false);
    assert.equal(result.accepted, false);
    assert.match(result.error, /rejected the sign-in: 535/);
    assert.doesNotMatch(result.error, /swordfish/);
    assert.equal(server.received.length, 0);
  });

  test('delivers to the addresses it can and names the one it cannot', async () => {
    const server = await openedServer({ rejectRcpt: 'gone@lab.test' });
    const result = await sendMail(settingsFor(server, { to: ['ops@lab.test', 'gone@lab.test'] }), mail);

    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.rejected, [{ address: 'gone@lab.test', error: '550 5.1.1 no such user' }]);
    assert.deepEqual(server.received[0].rcpts, ['ops@lab.test']);
  });

  test('gives up when every address is refused', async () => {
    const server = await openedServer({ rejectRcpt: 'ops@lab.test' });
    const result = await sendMail(settingsFor(server), mail);

    assert.equal(result.ok, false);
    assert.match(result.error, /refused every recipient — 550/);
    assert.equal(server.received.length, 0);
  });

  test('a message the server already has is not one to retry', async () => {
    const server = await openedServer({ dropAfterData: true });
    const result = await sendMail(settingsFor(server), mail);

    assert.equal(result.ok, false);
    assert.equal(result.accepted, true);
    assert.equal(result.retryable, false, 'the body went out, so a retry could page twice');
  });

  test('refuses to skip the TLS upgrade when the server cannot do it', async () => {
    const server = await openedServer();
    const result = await sendMail(settingsFor(server, { tls: 'starttls' }), mail);

    assert.equal(result.ok, false);
    assert.match(result.error, /does not offer STARTTLS/);
  });

  // The default TLS path with a real handshake: a certificate the client trusts, and the message
  // that comes out of the other side. A host with a private CA trusts it through the system
  // store or NODE_EXTRA_CA_CERTS; here the fixture is handed over directly.
  test('sends over a STARTTLS upgrade', async () => {
    const server = await openedServer({ startTls: tlsFiles, auth: true });
    const result = await sendMail(
      settingsFor(server, { tls: 'starttls', ca: tlsFiles.cert, user: 'netwatch', password: 'swordfish' }),
      mail,
    );

    assert.equal(result.ok, true, result.error);
    const [connection] = server.connections;
    assert.equal(connection.encrypted, true, 'the connection was upgraded');
    assert.equal(connection.mailFrom, 'netwatch@lab.test');
    assert.deepEqual(connection.rcpts, ['ops@lab.test']);
    assert.equal(server.received.length, 1);
    assert.match(server.received[0].message, /Subject: \[Netwatch\] nas-01 is down/);

    // Ordering, not just outcome: the sign-in and the message both went over the TLS session.
    const command = (name) => connection.log.find((entry) => entry.command === name);
    assert.deepEqual(command('AUTH'), { command: 'AUTH', encrypted: true });
    assert.deepEqual(command('MAIL'), { command: 'MAIL', encrypted: true });
  });

  test('sends over implicit TLS', async () => {
    const server = await openedServer({ implicit: tlsFiles });
    const result = await sendMail(settingsFor(server, { tls: 'implicit', ca: tlsFiles.cert }), mail);

    assert.equal(result.ok, true, result.error);
    assert.equal(server.connections[0].encrypted, true);
    assert.equal(server.received.length, 1);
    assert.match(server.received[0].message, /nas-01 is not responding/);
  });

  // A certificate the client cannot verify is an error, not a reason to carry on in the clear.
  test('refuses an untrusted certificate on STARTTLS, and sends nothing', async () => {
    const server = await openedServer({ startTls: tlsFiles });
    const result = await sendMail(settingsFor(server, { tls: 'starttls' }), mail);

    assert.equal(result.ok, false);
    assert.match(result.error, /certificate/i);
    assert.equal(server.received.length, 0, 'no message was sent');
    const [connection] = server.connections;
    assert.equal(connection.mailFrom, null, 'MAIL FROM never crossed the wire');
    assert.equal(
      connection.log.some((entry) => entry.command === 'MAIL'),
      false,
      'the client stopped after the failed handshake',
    );
    assert.equal(connection.encrypted, true, 'the server had upgraded; the client is the one that refused');
  });

  test('refuses an untrusted certificate on implicit TLS too', async () => {
    const server = await openedServer({ implicit: tlsFiles });
    const result = await sendMail(settingsFor(server, { tls: 'implicit' }), mail);

    assert.equal(result.ok, false);
    assert.match(result.error, /certificate/i);
    assert.equal(server.received.length, 0);
  });

  test('times out instead of hanging on a silent server', async () => {
    const server = await openedServer({ silent: true });
    const result = await sendMail(settingsFor(server), mail, { timeoutMs: 150 });

    assert.equal(result.ok, false);
    assert.match(result.error, /did not answer|stopped answering|closed the connection/);
  });
});

describe('email settings', () => {
  const valid = { host: 'smtp.lab.test', from: 'netwatch@lab.test', to: 'ops@lab.test' };

  test('accepts one address or a list, and defaults the port to the mode', () => {
    const one = readEmailSettings(valid, '');
    assert.deepEqual(one.problems, []);
    assert.deepEqual(one.settings.to, ['ops@lab.test']);
    assert.equal(one.settings.port, 587, 'starttls is the default, on 587');
    assert.equal(one.settings.tls, 'starttls');

    const secret = readEmailSettings(
      { ...valid, port: 465, tls: 'implicit', to: ['ops@lab.test', 'oncall@lab.test'], user: 'netwatch' },
      'swordfish',
    );
    assert.deepEqual(secret.problems, []);
    assert.equal(secret.settings.port, 465);
    assert.equal(secret.settings.password, 'swordfish');
  });

  test('never reads a password from the file', () => {
    const { settings, problems } = readEmailSettings({ ...valid, password: 'hunter2' }, '');
    assert.equal(settings, null);
    assert.ok(problems.some((problem) => /NETWATCH_SMTP_PASSWORD/.test(problem)));
  });

  test('needs the environment password when a user is set', () => {
    const { problems } = readEmailSettings({ ...valid, user: 'netwatch' }, '');
    assert.deepEqual(problems, ['alerts.email.user is set but NETWATCH_SMTP_PASSWORD is empty']);
  });

  test('only allows cleartext to a relay on this host', () => {
    const local = readEmailSettings({ ...valid, host: '127.0.0.1', tls: 'none' }, '');
    assert.deepEqual(local.problems, []);
    assert.equal(local.settings.port, 25);

    const remote = readEmailSettings({ ...valid, host: '192.168.1.9', tls: 'none' }, '');
    assert.match(remote.problems[0], /only for a relay on this host/);
  });

  test('says what is wrong with each field', () => {
    const { problems } = readEmailSettings(
      { host: 'not a host', tls: 'plaintext', port: 0, from: 'netwatch', to: ['a', 'b'], user: 'netwatch' },
      '',
    );
    assert.ok(problems.includes('alerts.email.host must be a hostname or IP address'));
    assert.ok(problems.includes('alerts.email.tls must be starttls, implicit or none'));
    assert.ok(problems.some((problem) => /alerts\.email\.port/.test(problem)));
    assert.ok(problems.includes('alerts.email.from must be a single email address'));
    assert.ok(problems.some((problem) => /is not a single email address/.test(problem)));
  });

  test('takes at most ten recipients', () => {
    const many = Array.from({ length: 11 }, (_, index) => `ops${index}@lab.test`);
    const { problems } = readEmailSettings({ ...valid, to: many }, '');
    assert.ok(problems.includes('alerts.email.to takes at most 10 addresses'));
  });

  test('an empty block is simply no email', () => {
    assert.deepEqual(readEmailSettings(undefined, ''), { settings: null, problems: [] });
    assert.deepEqual(readEmailSettings('', ''), { settings: null, problems: [] });
    assert.match(readEmailSettings([], '').problems[0], /must be an object/);
  });
});
