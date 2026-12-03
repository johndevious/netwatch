'use strict';

// A fake SMTP server, shared by the suites that need one: the greeting, EHLO capabilities, AUTH
// PLAIN and LOGIN, one message per connection, the refusals a monitor has to survive, and — when
// given a certificate — a real STARTTLS upgrade or an implicit-TLS listener.

const net = require('node:net');
const tls = require('node:tls');

const CRLF = Buffer.from('\r\n');

// options:
//   silent          never greet, to test the timeout
//   auth            advertise AUTH, remembering what the client sent
//   mechanisms      the mechanisms to advertise (default "PLAIN LOGIN")
//   authRejects     answer 535 to a sign-in
//   rejectRcpt      an address to refuse with 550
//   dataRejects     answer 554 to DATA
//   dropAfterData   accept the body, then drop the connection without the final 250
//   startTls        { key, cert } to advertise STARTTLS and upgrade when asked
//   implicit        { key, cert } to speak TLS from the first byte
function smtpServer(options = {}) {
  const received = [];
  const connections = [];
  const context = options.startTls || options.implicit ? tls.createSecureContext(options.startTls || options.implicit) : null;

  const protocol = (socket, state, greet) => {
    socket.on('error', () => {});
    if (greet && !options.silent) socket.write('220 fake.smtp ESMTP\r\n');

    let buffer = '';
    let inData = false;
    let body = [];
    let awaiting = null;

    const answer = (text) => socket.write(`${text}\r\n`);

    const onData = (chunk) => {
      // latin1 keeps one byte per character, so a TLS handshake that follows is not fed a
      // decoder's leftovers.
      buffer += chunk.toString('latin1');
      let cut;
      while ((cut = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        handleLine(line);
      }
    };

    const handleLine = (line) => {
      if (!inData && line !== '.') {
        // Every command with the state of the connection when it arrived, so a test can prove a
        // sign-in did not cross the wire before the upgrade.
        state.log.push({ command: line.split(/\s+/)[0].toUpperCase(), encrypted: Boolean(state.encrypted) });
      }
      if (inData) {
        if (line !== '.') {
          // Kept as bytes: the body is UTF-8 while the protocol above is ASCII, and latin1 is
          // only how the reader got here.
          body.push(Buffer.from(line, 'latin1'));
          return;
        }
        inData = false;
        if (options.dropAfterData) {
          socket.destroy();
          return;
        }
        state.message = Buffer.concat(body.flatMap((line, index) => (index ? [CRLF, line] : [line]))).toString('utf8');
        body = [];
        received.push({ ...state, rcpts: state.rcpts.slice() });
        answer('250 2.0.0 queued');
        return;
      }

      if (awaiting === 'user') {
        state.user = Buffer.from(line, 'base64').toString('utf8');
        awaiting = 'pass';
        answer('334 UGFzc3dvcmQ6');
        return;
      }
      if (awaiting === 'pass') {
        state.password = Buffer.from(line, 'base64').toString('utf8');
        awaiting = null;
        answer(options.authRejects ? '535 5.7.8 authentication failed' : '235 2.7.0 accepted');
        return;
      }

      const upper = line.toUpperCase();
      if (upper.startsWith('EHLO')) {
        const reply = ['250-fake.smtp greets you', '250-PIPELINING'];
        if (options.startTls) reply.push('250-STARTTLS');
        if (options.auth) reply.push(`250-AUTH ${options.mechanisms || 'PLAIN LOGIN'}`);
        reply.push('250 8BITMIME');
        socket.write(`${reply.join('\r\n')}\r\n`);
      } else if (upper.startsWith('AUTH PLAIN')) {
        const token = line.split(/\s+/)[2] || '';
        const [, user, password] = Buffer.from(token, 'base64').toString('utf8').split('\0');
        state.auth = { mechanism: 'PLAIN', user, password };
        answer(options.authRejects ? '535 5.7.8 authentication failed' : '235 2.7.0 accepted');
      } else if (upper === 'AUTH LOGIN') {
        awaiting = 'user';
        answer('334 VXNlcm5hbWU6');
      } else if (upper.startsWith('MAIL FROM')) {
        state.mailFrom = /<([^>]*)>/.exec(line)?.[1] || '';
        answer('250 2.1.0 ok');
      } else if (upper.startsWith('RCPT TO')) {
        const address = /<([^>]*)>/.exec(line)?.[1] || '';
        if (address === options.rejectRcpt) {
          answer('550 5.1.1 no such user');
        } else {
          state.rcpts.push(address);
          answer('250 2.1.5 ok');
        }
      } else if (upper === 'DATA') {
        if (options.dataRejects) answer('554 5.0.0 refused');
        else {
          inData = true;
          answer('354 end with a line containing only a dot');
        }
      } else if (upper === 'STARTTLS' && options.startTls) {
        answer('220 2.0.0 start TLS');
        // The handshake owns the socket from here: the plain reader has to let go of it.
        socket.removeListener('data', onData);
        socket.removeAllListeners('close');
        const secure = new tls.TLSSocket(socket, { isServer: true, secureContext: context });
        state.encrypted = true;
        protocol(secure, state, false);
      } else if (upper === 'STARTTLS') {
        answer('454 4.7.0 not today');
      } else if (upper === 'QUIT') {
        answer('221 2.0.0 bye');
        socket.end();
      } else {
        answer('250 2.0.0 ok');
      }
    };

    socket.on('data', onData);
  };

  const connect = (socket) => {
    const state = {
      auth: null,
      user: null,
      password: null,
      mailFrom: null,
      rcpts: [],
      message: null,
      encrypted: Boolean(options.implicit),
      log: [],
    };
    connections.push(state);
    protocol(socket, state, true);
  };

  const server = options.implicit
    ? tls.createServer(options.implicit, connect)
    : net.createServer(connect);

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        received,
        connections,
        close: () => {
          server.closeAllConnections?.();
          return new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

module.exports = { smtpServer };
