'use strict';

// A fake SMTP server, shared by the suites that need one: the greeting, EHLO capabilities, AUTH
// PLAIN and LOGIN, one message per connection, and the refusals a monitor has to survive.

const net = require('node:net');

// options:
//   silent          never greet, to test the timeout
//   auth            advertise AUTH, remembering what the client sent
//   mechanisms      the mechanisms to advertise (default "PLAIN LOGIN")
//   authRejects     answer 535 to a sign-in
//   rejectRcpt      an address to refuse with 550
//   dataRejects     answer 554 to DATA
//   dropAfterData   accept the body, then drop the connection without the final 250
function smtpServer(options = {}) {
  const received = [];
  const connections = [];

  const server = net.createServer((socket) => {
    const state = { auth: null, user: null, password: null, mailFrom: null, rcpts: [], message: null };
    connections.push(state);
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    if (!options.silent) socket.write('220 fake.smtp ESMTP\r\n');

    let buffer = '';
    let inData = false;
    let body = [];
    let awaiting = null;

    const answer = (text) => socket.write(`${text}\r\n`);

    socket.on('data', (chunk) => {
      buffer += chunk;
      let cut;
      while ((cut = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);

        if (inData) {
          if (line !== '.') {
            body.push(line);
            continue;
          }
          inData = false;
          if (options.dropAfterData) {
            socket.destroy();
            return;
          }
          state.message = body.join('\r\n');
          body = [];
          received.push({ ...state, rcpts: state.rcpts.slice() });
          answer('250 2.0.0 queued');
          continue;
        }

        if (awaiting === 'user') {
          state.user = Buffer.from(line, 'base64').toString('utf8');
          awaiting = 'pass';
          answer('334 UGFzc3dvcmQ6');
          continue;
        }
        if (awaiting === 'pass') {
          state.password = Buffer.from(line, 'base64').toString('utf8');
          awaiting = null;
          answer(options.authRejects ? '535 5.7.8 authentication failed' : '235 2.7.0 accepted');
          continue;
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
        } else if (upper === 'STARTTLS') {
          answer('454 4.7.0 not today');
        } else if (upper === 'QUIT') {
          answer('221 2.0.0 bye');
          socket.end();
        } else {
          answer('250 2.0.0 ok');
        }
      }
    });
  });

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
