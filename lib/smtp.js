'use strict';

// A small SMTP client on node:net and node:tls, because the monitor ships with no dependencies
// and an alert is a few lines of text. It speaks enough of RFC 5321 for that and nothing more:
// EHLO, STARTTLS or implicit TLS, AUTH PLAIN or LOGIN, one message to one or more recipients.
// Attachments, multipart bodies and DKIM signing are deliberately absent — a monitor that wanted
// those would be a different program.

const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');
const os = require('node:os');

const REPLY_TIMEOUT_MS = 10000;
const MAX_RECIPIENTS = 10;
const MAX_SUBJECT = 180;
const MAX_BODY = 8192;
const DEFAULT_PORT = { starttls: 587, implicit: 465, none: 25 };
const LOOPBACK = /^(?:127(?:\.\d+){1,3}|::1|localhost|\[::1\])$/i;
const HOST_PATTERN = /^[A-Za-z0-9._:%-]{1,253}$/;
const ADDRESS_PATTERN = /^[^\s@<>]+@[^\s@<>]+$/;
const LINE_BREAK = /[\r\n]/;

const printable = (value) => String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').trim();
const servername = (host) => (net.isIP(host) ? {} : { servername: host });
// A relay with a certificate from a private CA (the normal case on a home network) is trusted by
// the system store, by NODE_EXTRA_CA_CERTS for the service, or by this for a caller that has the
// certificate in hand — which is how the tests use the fixture without touching the store.
const trust = (settings) => (settings.ca ? { ca: settings.ca } : {});

// Everything a file can get wrong about an email block, phrased so the fix is obvious. The
// password is not one of the fields: it only ever comes from the environment.
function readEmailSettings(raw, password) {
  if (raw == null || raw === '') return { settings: null, problems: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { settings: null, problems: ['alerts.email must be an object'] };
  }

  const problems = [];
  if ('password' in raw) {
    problems.push('alerts.email.password is never read — put the password in NETWATCH_SMTP_PASSWORD');
  }

  const host = typeof raw.host === 'string' ? raw.host.trim() : '';
  if (!HOST_PATTERN.test(host)) problems.push('alerts.email.host must be a hostname or IP address');

  const mode = raw.tls == null ? 'starttls' : String(raw.tls).toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(DEFAULT_PORT, mode)) {
    problems.push('alerts.email.tls must be starttls, implicit or none');
  } else if (mode === 'none' && !LOOPBACK.test(host)) {
    // Cleartext is only safe where there is no wire between the two ends, and a login over it
    // would hand the password to anything on the path.
    problems.push('alerts.email.tls "none" is only for a relay on this host — use starttls or implicit');
  }

  const port = raw.port == null ? DEFAULT_PORT[mode] || 587 : Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    problems.push('alerts.email.port must be between 1 and 65535');
  }

  const from = typeof raw.from === 'string' ? raw.from.trim() : '';
  if (!ADDRESS_PATTERN.test(from) || LINE_BREAK.test(from)) {
    problems.push('alerts.email.from must be a single email address');
  }

  const listed = Array.isArray(raw.to) ? raw.to : typeof raw.to === 'string' ? [raw.to] : [];
  const to = listed.map((entry) => String(entry).trim()).filter(Boolean);
  if (!to.length) {
    problems.push('alerts.email.to needs at least one address');
  } else if (to.length > MAX_RECIPIENTS) {
    problems.push(`alerts.email.to takes at most ${MAX_RECIPIENTS} addresses`);
  }
  for (const address of to) {
    if (!ADDRESS_PATTERN.test(address) || LINE_BREAK.test(address)) {
      problems.push(`alerts.email.to has "${address}", which is not a single email address`);
    }
  }

  const user = typeof raw.user === 'string' ? raw.user.trim() : '';
  if (LINE_BREAK.test(user)) problems.push('alerts.email.user cannot contain a line break');
  const secret = typeof password === 'string' ? password : '';
  if (user && !secret) {
    problems.push('alerts.email.user is set but NETWATCH_SMTP_PASSWORD is empty');
  }

  if (problems.length) return { settings: null, problems };
  return {
    settings: { host, port, tls: mode, from, to, user, password: user ? secret : '' },
    problems: [],
  };
}

// Header text has to be ASCII; a name or subject outside that is RFC 2047 base64.
function encodeSubject(subject) {
  const clean = printable(subject).slice(0, MAX_SUBJECT);
  return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

// A whole message: the headers the receiving end needs, then the body with CRLF line endings.
// A body line that starts with a dot would end the message early, so it is doubled.
function buildMessage(settings, mail) {
  const domain = settings.from.split('@')[1] || 'netwatch.local';
  const headers = [
    `From: Netwatch <${settings.from}>`,
    `To: ${settings.to.join(', ')}`,
    `Subject: ${encodeSubject(mail.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
  ];
  const body = String(mail.text == null ? '' : mail.text)
    .replace(/\r\n|\r|\n/g, '\n')
    .slice(0, MAX_BODY)
    .split('\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
  return `${headers.join('\r\n')}\r\n\r\n${body}`;
}

// The reply reader: SMTP answers are `NNN text`, with `NNN-text` continuing for another line.
// One read() per reply, however many lines it took.
class Session {
  constructor() {
    this.socket = null;
    this.buffer = '';
    this.partial = [];
    this.replies = [];
    this.waiting = null;
    this.error = null;
  }

  attach(socket, timeoutMs) {
    this.socket = socket;
    this.buffer = '';
    socket.setEncoding('utf8');
    socket.setTimeout(timeoutMs);
    socket.on('data', (chunk) => this.feed(chunk));
    socket.on('error', (err) => this.fail(err));
    socket.on('timeout', () => this.fail(new Error('the server stopped answering')));
    socket.on('close', () => this.fail(new Error('the server closed the connection')));
  }

  detach() {
    if (!this.socket) return null;
    const socket = this.socket;
    socket.removeAllListeners();
    socket.setTimeout(0);
    this.socket = null;
    return socket;
  }

  feed(chunk) {
    this.buffer += chunk;
    let cut;
    while ((cut = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, cut).replace(/\r$/, '');
      this.buffer = this.buffer.slice(cut + 1);
      const match = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!match) continue; // a continuation the server did not label; nothing to answer
      this.partial.push(line);
      if (match[2] === '-') continue;
      const reply = { code: Number(match[1]), text: match[3], lines: this.partial.slice() };
      this.partial = [];
      if (this.waiting) {
        const { resolve } = this.waiting;
        this.waiting = null;
        resolve(reply);
      } else {
        this.replies.push(reply);
      }
    }
  }

  read() {
    if (this.replies.length) return Promise.resolve(this.replies.shift());
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => {
      this.waiting = { resolve, reject };
    });
  }

  fail(err) {
    if (this.error) return;
    this.error = err;
    if (this.waiting) {
      const { reject } = this.waiting;
      this.waiting = null;
      reject(err);
    }
  }

  write(text) {
    if (!this.socket) throw new Error('the connection is gone');
    this.socket.write(text);
  }

  async ask(command) {
    this.write(`${command}\r\n`);
    return this.read();
  }
}

function expect(reply, codes, what) {
  const wanted = Array.isArray(codes) ? codes : [codes];
  if (!wanted.includes(reply.code)) throw new Error(`${what}: ${reply.code} ${reply.text}`.trim());
  return reply;
}

function capabilities(reply) {
  const caps = new Map();
  for (const line of reply.lines) {
    const body = line.slice(4).trim();
    if (!body) continue;
    const [keyword, ...rest] = body.split(/\s+/);
    caps.set(keyword.toUpperCase(), rest.join(' '));
  }
  return caps;
}

function authMechanisms(caps) {
  const listed = caps.get('AUTH') || [...caps.keys()].filter((key) => key.startsWith('AUTH=')).join(' ');
  return listed
    .split(/\s+/)
    .map((mechanism) => mechanism.replace(/^AUTH=/, '').trim().toUpperCase())
    .filter(Boolean);
}

const clientName = () =>
  String(os.hostname() || '')
    .replace(/[^A-Za-z0-9.-]/g, '')
    .slice(0, 63) || 'localhost';

function connect(settings, timeoutMs) {
  return new Promise((resolve, reject) => {
    const implicit = settings.tls === 'implicit';
    const socket = implicit
      ? tls.connect({ host: settings.host, port: settings.port, ...servername(settings.host), ...trust(settings) })
      : net.connect({ host: settings.host, port: settings.port });

    const done = () => {
      socket.removeListener('error', reject);
      socket.setTimeout(0);
      resolve(socket);
    };
    socket.once(implicit ? 'secureConnect' : 'connect', done);
    socket.once('error', reject);
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error('the server did not answer')));
  });
}

function upgrade(session, settings, timeoutMs) {
  const plain = session.detach();
  return new Promise((resolve, reject) => {
    const secure = tls.connect({ socket: plain, ...servername(settings.host), ...trust(settings) });
    secure.once('secureConnect', () => {
      secure.setTimeout(0);
      secure.removeListener('error', reject);
      resolve(secure);
    });
    secure.once('error', reject);
    secure.setTimeout(timeoutMs, () => secure.destroy(new Error('the TLS handshake did not finish')));
  });
}

// Sends one message. Never throws: an alerting path that raises into a check loop is worse than
// one that reports, so every failure comes back as { ok: false, error }.
async function sendMail(settings, mail, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : REPLY_TIMEOUT_MS;
  const session = new Session();
  // Set once the server has the message in its hands: a failure after that may still have
  // delivered it, so the caller must not retry and send it twice.
  let accepted = false;

  try {
    const socket = await connect(settings, timeoutMs);
    session.attach(socket, timeoutMs);
    expect(await session.read(), 220, 'the server did not greet');

    let caps = capabilities(expect(await session.ask(`EHLO ${clientName()}`), 250, 'the server refused EHLO'));

    if (settings.tls === 'starttls') {
      if (!caps.has('STARTTLS')) {
        throw new Error('the server does not offer STARTTLS, so the message — and any sign-in — would cross in the clear');
      }
      expect(await session.ask('STARTTLS'), 220, 'the server refused STARTTLS');
      session.attach(await upgrade(session, settings, timeoutMs), timeoutMs);
      caps = capabilities(expect(await session.ask(`EHLO ${clientName()}`), 250, 'the server refused EHLO after TLS'));
    }

    if (settings.user) {
      const offered = authMechanisms(caps);
      if (offered.includes('PLAIN')) {
        const token = Buffer.from(`\0${settings.user}\0${settings.password}`, 'utf8').toString('base64');
        expect(await session.ask(`AUTH PLAIN ${token}`), 235, 'the server rejected the sign-in');
      } else if (offered.includes('LOGIN')) {
        expect(await session.ask('AUTH LOGIN'), 334, 'the server rejected the sign-in');
        expect(await session.ask(Buffer.from(settings.user, 'utf8').toString('base64')), 334, 'the server rejected the sign-in');
        expect(await session.ask(Buffer.from(settings.password, 'utf8').toString('base64')), 235, 'the server rejected the sign-in');
      } else {
        throw new Error('the server offers no AUTH PLAIN or AUTH LOGIN');
      }
    }

    expect(await session.ask(`MAIL FROM:<${settings.from}>`), 250, 'the server refused the sender');

    // One RCPT per recipient, so one bad address cannot hide the others.
    const rejected = [];
    let taken = 0;
    for (const address of settings.to) {
      const reply = await session.ask(`RCPT TO:<${address}>`);
      if (reply.code === 250 || reply.code === 251) taken += 1;
      else rejected.push({ address, error: `${reply.code} ${reply.text}`.trim() });
    }
    if (!taken) {
      throw new Error(`the server refused every recipient — ${rejected.length ? rejected[0].error : 'no answer'}`);
    }

    expect(await session.ask('DATA'), 354, 'the server refused the message');
    accepted = true;
    session.write(`${buildMessage(settings, mail)}\r\n.\r\n`);
    const done = await session.read();
    if (done.code !== 250) throw new Error(`the server did not take the message: ${done.code} ${done.text}`.trim());

    // The message is already accepted; a QUIT that never gets answered is not a failure.
    try {
      await session.ask('QUIT');
    } catch {
      // nothing to do about it
    }
    return { ok: true, status: done.code, rejected };
  } catch (err) {
    // A relay name that resolves to several addresses and refuses on all of them arrives as an
    // AggregateError with an empty message, so the code is the only thing worth showing.
    return {
      ok: false,
      error: err.message || err.code || 'the message could not be sent',
      accepted,
      retryable: !accepted,
    };
  } finally {
    const socket = session.detach();
    if (socket) socket.destroy();
  }
}

module.exports = { readEmailSettings, sendMail, buildMessage };
