import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { generateCertChain } from '../src/x509.js';
import {
  sendSmtpMail,
  extractEnvelopeAddress,
  encodeMimeHeader,
} from '../src/smtp-client.js';

function createMockSmtpServer({
  mode = 'starttls', // 'starttls' | 'implicit' | 'plain' | 'no-starttls' | 'stall'
  cert,
  key,
  authModes = ['PLAIN', 'LOGIN'],
  expectedUser = null,
  expectedPass = null,
} = {}) {
  const state = {
    commands: [],
    ehloCount: 0,
    postTlsEhlo: false,
    tlsUpgraded: false,
    authUsed: null,
    mailFrom: null,
    rcptTo: null,
    rawData: '',
    unstuffedData: '',
    connections: 0,
  };

  function handleConnection(initialSocket, initiallySecure) {
    state.connections++;
    let sock = initialSocket;
    let secured = initiallySecure;
    let inData = false;
    let dataBuf = '';
    let lineBuf = '';
    let loginStep = 0;
    let loginUser = '';

    sock.on('error', () => {});

    if (mode === 'stall') {
      // Never send greeting banner so client timeout triggers cleanly
      return;
    }

    const write = (line) => {
      if (!sock.destroyed) sock.write(`${line}\r\n`);
    };

    const onData = (chunk) => {
      const text = chunk.toString('utf8');
      if (inData) {
        dataBuf += text;
        const termIdx = dataBuf.indexOf('\r\n.\r\n');
        if (termIdx !== -1) {
          inData = false;
          state.rawData = dataBuf.slice(0, termIdx);
          state.unstuffedData = state.rawData.replace(/(^|\r\n)\.\./g, '$1.');
          dataBuf = '';
          write('250 2.0.0 OK queued');
        }
        return;
      }

      lineBuf += text;
      let idx;
      while ((idx = lineBuf.indexOf('\r\n')) !== -1) {
        const line = lineBuf.slice(0, idx);
        lineBuf = lineBuf.slice(idx + 2);
        processLine(line);
        if (inData) {
          if (lineBuf.length > 0) {
            const leftover = lineBuf;
            lineBuf = '';
            onData(Buffer.from(leftover, 'utf8'));
          }
          break;
        }
      }
    };

    const processLine = (line) => {
      if (loginStep === 1) {
        loginUser = Buffer.from(line, 'base64').toString('utf8');
        loginStep = 2;
        write('334 UGFzc3dvcmQ6');
        return;
      }
      if (loginStep === 2) {
        const pass = Buffer.from(line, 'base64').toString('utf8');
        loginStep = 0;
        state.authUsed = 'LOGIN';
        if (loginUser === expectedUser && pass === expectedPass) {
          write('235 2.7.0 Authentication successful');
        } else {
          write('535 5.7.8 Authentication credentials invalid');
        }
        return;
      }

      const upper = line.toUpperCase();
      state.commands.push(upper.startsWith('AUTH PLAIN ') ? 'AUTH PLAIN <redacted>' : line);

      if (upper.startsWith('EHLO ')) {
        state.ehloCount++;
        if (secured) state.postTlsEhlo = true;
        const caps = ['250-localhost mock SMTP'];
        if (mode === 'starttls' && !secured) {
          caps.push('250-STARTTLS');
        }
        if (authModes.length > 0 && (secured || mode === 'plain')) {
          caps.push(`250-AUTH ${authModes.join(' ')}`);
        }
        caps.push('250 OK');
        for (const c of caps) write(c);
        return;
      }

      if (upper === 'STARTTLS' && mode === 'starttls' && !secured) {
        write('220 2.0.0 Ready to start TLS');
        sock.removeListener('data', onData);
        const tlsSock = new tls.TLSSocket(sock, {
          isServer: true,
          cert,
          key,
        });
        tlsSock.on('error', () => {});
        sock = tlsSock;
        secured = true;
        state.tlsUpgraded = true;
        tlsSock.on('data', onData);
        return;
      }

      if (upper.startsWith('AUTH PLAIN ')) {
        state.authUsed = 'PLAIN';
        const decoded = Buffer.from(line.slice(11).trim(), 'base64').toString('utf8');
        const [, user, pass] = decoded.split('\0');
        if (user === expectedUser && pass === expectedPass) {
          write('235 2.7.0 Authentication successful');
        } else {
          write('535 5.7.8 Authentication credentials invalid');
        }
        return;
      }

      if (upper === 'AUTH LOGIN') {
        loginStep = 1;
        write('334 VXNlcm5hbWU6');
        return;
      }

      if (upper.startsWith('MAIL FROM:')) {
        state.mailFrom = line.slice(10).trim();
        write('250 2.1.0 OK');
        return;
      }

      if (upper.startsWith('RCPT TO:')) {
        state.rcptTo = line.slice(8).trim();
        write('250 2.1.5 OK');
        return;
      }

      if (upper === 'DATA') {
        inData = true;
        dataBuf = '';
        write('354 End data with <CR><LF>.<CR><LF>');
        return;
      }

      if (upper === 'QUIT') {
        write('221 2.0.0 Bye');
        sock.end();
        return;
      }

      write('500 5.5.1 Unrecognized command');
    };

    sock.on('data', onData);
    write('220 localhost ESMTP Mock');
  }

  const server = mode === 'implicit'
    ? tls.createServer({ cert, key }, (s) => handleConnection(s, true))
    : net.createServer((s) => handleConnection(s, false));

  return { server, state };
}

async function startServer(t, opts) {
  const { server, state } = createMockSmtpServer(opts);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { port: server.address().port, state };
}

test('extractEnvelopeAddress and encodeMimeHeader validate and sanitize headers', () => {
  assert.equal(extractEnvelopeAddress('admin@example.test'), 'admin@example.test');
  assert.equal(extractEnvelopeAddress('AgentLB <noreply@example.test>'), 'noreply@example.test');
  assert.throws(() => extractEnvelopeAddress('bad\r\nBcc: evil@example.test'), /CR|LF|control|invalid/i);
  assert.throws(() => extractEnvelopeAddress('a@b.test><c@d.test'), /invalid|envelope|angle/i);
  assert.throws(() => extractEnvelopeAddress('missing-at-sign'), /invalid|envelope/i);

  assert.equal(encodeMimeHeader('Plain ASCII Subject'), 'Plain ASCII Subject');
  const encoded = encodeMimeHeader('[Agent LB] Resetowanie hasła do panelu');
  assert.match(encoded, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
  const decoded = Buffer.from(encoded.slice(10, -2), 'base64').toString('utf8');
  assert.equal(decoded, '[Agent LB] Resetowanie hasła do panelu');
  assert.throws(() => encodeMimeHeader('Bad\r\nHeader: injected'), /CR|LF|control|invalid/i);
});

test('sendSmtpMail delivers via STARTTLS with strict CA, AUTH PLAIN, UTF-8 subject, and dot-stuffing', async (t) => {
  const { caCertPem, leafCertPem, leafKeyPem } = generateCertChain(['localhost']);
  const { port, state } = await startServer(t, {
    mode: 'starttls',
    cert: leafCertPem,
    key: leafKeyPem,
    authModes: ['PLAIN', 'LOGIN'],
    expectedUser: 'mailer',
    expectedPass: 'super-secret-smtp-pass',
  });

  await sendSmtpMail(
    {
      host: 'localhost',
      port,
      tls: 'starttls',
      ca: caCertPem,
      rejectUnauthorized: true,
      user: 'mailer',
      pass: 'super-secret-smtp-pass',
      from: 'AgentLB <noreply@example.test>',
    },
    {
      to: 'operator@example.test',
      subject: '[Agent LB] Resetowanie hasła',
      text: 'Hello\n.leading dot\n..double dot\nEnd',
    }
  );

  assert.equal(state.tlsUpgraded, true);
  assert.equal(state.postTlsEhlo, true);
  assert.equal(state.ehloCount, 2);
  assert.equal(state.authUsed, 'PLAIN');
  assert.equal(state.mailFrom, '<noreply@example.test>');
  assert.equal(state.rcptTo, '<operator@example.test>');
  assert.match(state.rawData, /Subject: =\?UTF-8\?B\?/);
  assert.match(state.rawData, /\r\n\.\.leading dot\r\n\.\.\.double dot\r\n/);
  assert.match(state.unstuffedData, /\r\n\.leading dot\r\n\.\.double dot\r\nEnd$/);
});

test('sendSmtpMail delivers via implicit TLS with AUTH LOGIN fallback', async (t) => {
  const { caCertPem, leafCertPem, leafKeyPem } = generateCertChain(['localhost']);
  const { port, state } = await startServer(t, {
    mode: 'implicit',
    cert: leafCertPem,
    key: leafKeyPem,
    authModes: ['LOGIN'],
    expectedUser: 'login-user',
    expectedPass: 'login-pass-999',
  });

  await sendSmtpMail(
    {
      host: 'localhost',
      port,
      tls: 'implicit',
      ca: caCertPem,
      rejectUnauthorized: true,
      user: 'login-user',
      pass: 'login-pass-999',
      from: 'noreply@example.test',
    },
    {
      to: 'operator@example.test',
      subject: 'Implicit TLS Test',
      text: 'Delivered over port 465 style implicit TLS.',
    }
  );

  assert.equal(state.authUsed, 'LOGIN');
  assert.equal(state.mailFrom, '<noreply@example.test>');
  assert.equal(state.rcptTo, '<operator@example.test>');
});

test('sendSmtpMail rejects untrusted TLS certificates by default (rejectUnauthorized: true)', async (t) => {
  const { leafCertPem, leafKeyPem } = generateCertChain(['localhost']);
  const { port } = await startServer(t, {
    mode: 'starttls',
    cert: leafCertPem,
    key: leafKeyPem,
  });

  await assert.rejects(
    () => sendSmtpMail(
      {
        host: 'localhost',
        port,
        tls: 'starttls',
        from: 'noreply@example.test',
      },
      {
        to: 'operator@example.test',
        subject: 'Should Fail Cert Check',
        text: 'Untrusted CA',
      }
    ),
    /certificate|self-signed|unable to verify/i
  );
});

test('sendSmtpMail fails closed when STARTTLS is not advertised (anti-STRIPTLS)', async (t) => {
  const { port, state } = await startServer(t, { mode: 'no-starttls' });

  await assert.rejects(
    () => sendSmtpMail(
      {
        host: '127.0.0.1',
        port,
        tls: 'starttls',
        from: 'noreply@example.test',
      },
      {
        to: 'operator@example.test',
        subject: 'Must Not Downgrade',
        text: 'Secret reset token',
      }
    ),
    /STARTTLS/i
  );

  assert.equal(state.mailFrom, null, 'must never transmit mail after missing STARTTLS');
});

test('sendSmtpMail allows explicit plaintext opt-in only with tls: "none"', async (t) => {
  const { port, state } = await startServer(t, { mode: 'plain', authModes: [] });

  await sendSmtpMail(
    {
      host: '127.0.0.1',
      port,
      tls: 'none',
      from: 'noreply@example.test',
    },
    {
      to: 'operator@example.test',
      subject: 'Explicit Plaintext',
      text: 'Opt-in plaintext body',
    }
  );

  assert.equal(state.mailFrom, '<noreply@example.test>');
  assert.equal(state.rcptTo, '<operator@example.test>');
});

test('sendSmtpMail rejects CRLF/NUL injection before connecting and never leaks passwords in auth errors', async (t) => {
  const { port, state } = await startServer(t, {
    mode: 'plain',
    authModes: ['PLAIN'],
    expectedUser: 'good-user',
    expectedPass: 'good-pass',
  });

  const injections = [
    [{ host: '127.0.0.1', port, tls: 'none', from: 'a@b.test\r\nRCPT TO:<evil@b.test>' }, { to: 'u@b.test', subject: 'ok', text: 'ok' }],
    [{ host: '127.0.0.1', port, tls: 'none', from: 'a@b.test' }, { to: 'u@b.test\nBcc: x@b.test', subject: 'ok', text: 'ok' }],
    [{ host: '127.0.0.1', port, tls: 'none', from: 'a@b.test' }, { to: 'u@b.test', subject: 'ok\r\nX-Evil: 1', text: 'ok' }],
    [{ host: '127.0.0.1', port, tls: 'none', from: 'a@b.test', user: 'u\0evil', pass: 'p' }, { to: 'u@b.test', subject: 'ok', text: 'ok' }],
  ];
  for (const [cfg, msg] of injections) {
    await assert.rejects(() => sendSmtpMail(cfg, msg));
  }
  assert.equal(state.connections, 0, 'invalid headers must be rejected before opening a socket');

  const secretPass = 'MY-UNIQUE-SMTP-SECRET-42';
  let caughtErr;
  try {
    await sendSmtpMail(
      { host: '127.0.0.1', port, tls: 'none', from: 'a@b.test', user: 'good-user', pass: secretPass },
      { to: 'u@b.test', subject: 'Auth Fail', text: 'body' }
    );
  } catch (err) {
    caughtErr = err;
  }
  assert.ok(caughtErr, 'wrong SMTP password must throw');
  assert.ok(!caughtErr.message.includes(secretPass), 'error message must never contain SMTP password');
  assert.ok(!caughtErr.message.includes(Buffer.from(secretPass).toString('base64')), 'error message must never contain base64 password');
});

test('sendSmtpMail omits TLS SNI servername when host is an IP literal (RFC 6066)', async (t) => {
  const { leafCertPem, leafKeyPem } = generateCertChain(['localhost']);
  const { port, state } = await startServer(t, {
    mode: 'starttls',
    cert: leafCertPem,
    key: leafKeyPem,
    authModes: [],
  });

  const warnings = [];
  const onWarning = (w) => warnings.push(w.message || String(w));
  process.on('warning', onWarning);
  try {
    await sendSmtpMail(
      {
        host: '127.0.0.1',
        port,
        tls: 'starttls',
        rejectUnauthorized: false,
        from: 'noreply@example.test',
      },
      {
        to: 'operator@example.test',
        subject: 'IP Literal STARTTLS',
        text: 'Delivered to IP literal host without SNI warning',
      }
    );
  } finally {
    process.removeListener('warning', onWarning);
  }

  assert.equal(state.tlsUpgraded, true);
  assert.equal(warnings.some((m) => /servername|IP address/i.test(m)), false);
});

test('sendSmtpMail enforces bounded timeout and tears down hung sockets cleanly', async (t) => {
  const { port } = await startServer(t, { mode: 'stall' });

  await assert.rejects(
    () => sendSmtpMail(
      {
        host: '127.0.0.1',
        port,
        tls: 'none',
        from: 'noreply@example.test',
        timeoutMs: 200,
      },
      {
        to: 'operator@example.test',
        subject: 'Timeout Test',
        text: 'Should time out',
      }
    ),
    /timed out/i
  );
});
