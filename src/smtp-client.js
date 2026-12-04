import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';

const CONTROL_RE = /[\r\n\0]/;
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]*$/;
const MAX_LINE_BUFFER = 64 * 1024;

function assertNoControl(value, label) {
  if (typeof value !== 'string' || CONTROL_RE.test(value)) {
    throw new Error(`Invalid SMTP ${label}: must be a string without CR, LF, or NUL`);
  }
}

/**
 * Extract a bare RFC 5321 envelope addr-spec from either "user@example.com"
 * or "Display Name <user@example.com>", rejecting CRLF/NUL and angle-bracket smuggling.
 */
export function extractEnvelopeAddress(raw) {
  assertNoControl(raw, 'address');
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Invalid SMTP address: empty value');
  }

  let addr = trimmed;
  if (trimmed.includes('<') || trimmed.includes('>')) {
    const match = trimmed.match(/^[^<>]*<([^<>\s]+)>$/);
    if (!match) {
      throw new Error('Invalid SMTP envelope address: malformed angle brackets');
    }
    addr = match[1];
  }

  if (/[\s<>\x00-\x1f\x7f]/.test(addr)) {
    throw new Error('Invalid SMTP envelope address: illegal characters');
  }

  const atIndex = addr.indexOf('@');
  if (atIndex <= 0 || atIndex !== addr.lastIndexOf('@') || atIndex === addr.length - 1) {
    throw new Error('Invalid SMTP envelope address: missing local part or domain');
  }

  const domain = addr.slice(atIndex + 1);
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) {
    throw new Error('Invalid SMTP envelope address: invalid domain');
  }

  return addr;
}

/**
 * Encode an email header value using RFC 2047 UTF-8 Base64 when non-ASCII
 * characters are present, while rejecting CR, LF, and NUL injection.
 */
export function encodeMimeHeader(text) {
  assertNoControl(text, 'header');
  if (PRINTABLE_ASCII_RE.test(text)) {
    return text;
  }
  const encoded = Buffer.from(text, 'utf8').toString('base64');
  return `=?UTF-8?B?${encoded}?=`;
}

function defaultEhloDomain() {
  const host = (os.hostname() || '').trim().replace(/[^A-Za-z0-9.-]/g, '').replace(/^[.-]+|[.-]+$/g, '');
  return host || 'localhost';
}

function parseAuthMechanisms(ehloLines) {
  const mechs = new Set();
  for (const line of ehloLines) {
    const match = line.match(/^250[- ]AUTH[ =](.+)$/i);
    if (match) {
      for (const token of match[1].trim().split(/\s+/)) {
        if (token) mechs.add(token.toUpperCase());
      }
    }
  }
  return mechs;
}

function sanitizeError(err, secrets) {
  let msg = err?.message || 'SMTP delivery failed';
  for (const secret of secrets) {
    if (secret && msg.includes(secret)) {
      msg = msg.split(secret).join('[REDACTED]');
    }
  }
  if (msg === err?.message) return err;
  const clean = new Error(msg);
  if (err?.code) clean.code = err.code;
  return clean;
}

function attachReader(sock, getTimeoutError) {
  let buffer = '';
  let currentLines = [];
  const queuedResponses = [];
  let pending = null;
  let ended = false;
  let endError = null;

  const failPending = (err) => {
    ended = true;
    endError = endError || err;
    if (pending) {
      const { reject } = pending;
      pending = null;
      reject(endError);
    }
  };

  const deliverResponse = (resp) => {
    if (pending) {
      const { resolve } = pending;
      pending = null;
      resolve(resp);
    } else {
      queuedResponses.push(resp);
    }
  };

  const onData = (chunk) => {
    buffer += chunk.toString('utf8');
    if (buffer.length > MAX_LINE_BUFFER) {
      failPending(new Error('SMTP server response exceeded maximum buffer size'));
      sock.destroy();
      return;
    }

    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const rawLine = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      currentLines.push(line);

      const finalMatch = line.match(/^(\d{3})(?: |$)/);
      if (finalMatch) {
        const code = Number(finalMatch[1]);
        const lines = currentLines;
        currentLines = [];
        deliverResponse({ code, lines });
      }
    }
  };

  const onError = (err) => {
    failPending(getTimeoutError() || err || new Error('SMTP socket error'));
  };

  const onClose = () => {
    failPending(getTimeoutError() || new Error('SMTP connection closed unexpectedly'));
  };

  const onEnd = () => {
    failPending(getTimeoutError() || new Error('SMTP connection ended unexpectedly'));
  };

  sock.on('data', onData);
  sock.on('error', onError);
  sock.on('close', onClose);
  sock.on('end', onEnd);

  return {
    readResponse() {
      if (queuedResponses.length > 0) {
        return Promise.resolve(queuedResponses.shift());
      }
      if (ended) {
        return Promise.reject(endError || new Error('SMTP connection closed'));
      }
      return new Promise((resolve, reject) => {
        pending = { resolve, reject };
      });
    },
    abort(err) {
      failPending(err);
    },
    detach() {
      sock.removeListener('data', onData);
      sock.removeListener('error', onError);
      sock.removeListener('close', onClose);
      sock.removeListener('end', onEnd);
    },
  };
}

/**
 * Deliver a plain-text email over native node:net / node:tls SMTP.
 * Supports STARTTLS (default, fail-closed), implicit TLS (port 465), explicit plaintext (tls: 'none'),
 * AUTH PLAIN / AUTH LOGIN, RFC 2047 UTF-8 subjects, RFC 5321 dot-stuffing, and bounded timeouts.
 */
export async function sendSmtpMail(smtpConfig, message) {
  if (!smtpConfig || typeof smtpConfig !== 'object') {
    throw new Error('SMTP configuration is required');
  }
  if (!message || typeof message !== 'object') {
    throw new Error('SMTP message is required');
  }

  assertNoControl(smtpConfig.host, 'host');
  const host = smtpConfig.host.trim();
  if (!host || /\s/.test(host)) {
    throw new Error('Invalid SMTP host');
  }

  const port = Number(smtpConfig.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid SMTP port: must be an integer between 1 and 65535');
  }

  const tlsMode = smtpConfig.tls ?? 'starttls';
  if (tlsMode !== 'starttls' && tlsMode !== 'implicit' && tlsMode !== 'none') {
    throw new Error(`Invalid SMTP tls mode: ${tlsMode}`);
  }

  const rejectUnauthorized = smtpConfig.rejectUnauthorized !== false;
  const timeoutMs = smtpConfig.timeoutMs ?? 10000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 300000) {
    throw new Error('Invalid SMTP timeoutMs');
  }

  const hasUser = smtpConfig.user !== undefined && smtpConfig.user !== null && smtpConfig.user !== '';
  const hasPass = smtpConfig.pass !== undefined && smtpConfig.pass !== null && smtpConfig.pass !== '';
  if (hasUser !== hasPass) {
    throw new Error('SMTP authentication requires both user and pass');
  }
  if (hasUser) {
    assertNoControl(smtpConfig.user, 'user');
    assertNoControl(smtpConfig.pass, 'pass');
  }

  let ehloDomain;
  if (smtpConfig.ehloDomain !== undefined) {
    assertNoControl(smtpConfig.ehloDomain, 'ehloDomain');
    ehloDomain = smtpConfig.ehloDomain.trim();
    if (!ehloDomain || /\s/.test(ehloDomain)) {
      throw new Error('Invalid SMTP ehloDomain');
    }
  } else {
    ehloDomain = defaultEhloDomain();
  }

  const fromAddr = extractEnvelopeAddress(smtpConfig.from);
  const toAddr = extractEnvelopeAddress(message.to);
  const fromHeader = smtpConfig.from.trim();
  const toHeader = message.to.trim();
  const encodedSubject = encodeMimeHeader(message.subject);

  if (typeof message.text !== 'string') {
    throw new Error('Invalid SMTP message text: must be a string');
  }

  // RFC 6066: never pass IP literals as TLS SNI servername.
  const servername = net.isIP(host) ? undefined : host;

  const secretsToRedact = hasPass
    ? [
        smtpConfig.pass,
        Buffer.from(smtpConfig.pass, 'utf8').toString('base64'),
        Buffer.from(`\0${smtpConfig.user}\0${smtpConfig.pass}`, 'utf8').toString('base64'),
      ]
    : [];

  let activeSocket = null;
  let reader = null;
  let timedOut = false;
  let activeAbort = null;
  let timeoutHandle = null;

  const getTimeoutError = () => (timedOut ? new Error('SMTP connection timed out') : null);

  const startTimer = () => {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      const err = new Error('SMTP connection timed out');
      if (activeAbort) {
        const fn = activeAbort;
        activeAbort = null;
        fn(err);
      }
      if (reader) {
        reader.abort(err);
      }
      if (activeSocket && !activeSocket.destroyed) {
        activeSocket.destroy();
      }
    }, timeoutMs);
    if (typeof timeoutHandle.unref === 'function') {
      timeoutHandle.unref();
    }
  };

  const writeRaw = (data) => new Promise((resolve, reject) => {
    if (timedOut) {
      reject(new Error('SMTP connection timed out'));
      return;
    }
    if (!activeSocket || activeSocket.destroyed) {
      reject(new Error('SMTP socket is closed'));
      return;
    }
    activeSocket.write(data, 'utf8', (err) => {
      if (err) reject(getTimeoutError() || err);
      else resolve();
    });
  });

  const expectResponse = async (expectedCodes, { redact = false } = {}) => {
    const resp = await reader.readResponse();
    if (!expectedCodes.includes(resp.code)) {
      if (redact) {
        throw new Error(`SMTP authentication failed (${resp.code})`);
      }
      throw new Error(`SMTP command failed: expected ${expectedCodes.join('/')} but received ${resp.code}`);
    }
    return resp;
  };

  const sendCommand = async (cmd, expectedCodes, opts = {}) => {
    await writeRaw(`${cmd}\r\n`);
    return expectResponse(expectedCodes, opts);
  };

  const connectPlain = () => new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    activeSocket = sock;
    const cleanup = () => {
      sock.removeListener('connect', onConnect);
      sock.removeListener('error', onError);
      sock.removeListener('close', onClose);
      activeAbort = null;
    };
    const onConnect = () => {
      cleanup();
      resolve(sock);
    };
    const onError = (err) => {
      cleanup();
      reject(getTimeoutError() || err);
    };
    const onClose = () => {
      cleanup();
      reject(getTimeoutError() || new Error('SMTP connection closed before connect'));
    };
    activeAbort = (err) => {
      cleanup();
      sock.on('error', () => {});
      reject(err);
    };
    sock.once('connect', onConnect);
    sock.once('error', onError);
    sock.once('close', onClose);
  });

  const connectTls = (existingSocket = null) => new Promise((resolve, reject) => {
    const tlsOpts = {
      ...(existingSocket ? { socket: existingSocket } : { host, port }),
      ...(servername ? { servername } : {}),
      rejectUnauthorized,
      minVersion: 'TLSv1.2',
      ...(smtpConfig.ca ? { ca: smtpConfig.ca } : {}),
    };
    const tlsSock = tls.connect(tlsOpts);
    activeSocket = tlsSock;
    const cleanup = () => {
      tlsSock.removeListener('secureConnect', onSecure);
      tlsSock.removeListener('error', onError);
      tlsSock.removeListener('close', onClose);
      activeAbort = null;
    };
    const onSecure = () => {
      const nextReader = attachReader(tlsSock, getTimeoutError);
      cleanup();
      resolve({ socket: tlsSock, reader: nextReader });
    };
    const onError = (err) => {
      cleanup();
      reject(getTimeoutError() || err);
    };
    const onClose = () => {
      cleanup();
      reject(getTimeoutError() || new Error('SMTP TLS connection closed during handshake'));
    };
    activeAbort = (err) => {
      cleanup();
      tlsSock.on('error', () => {});
      reject(err);
    };
    tlsSock.once('secureConnect', onSecure);
    tlsSock.once('error', onError);
    tlsSock.once('close', onClose);
  });

  startTimer();

  try {
    let ehloResp;

    if (tlsMode === 'implicit') {
      ({ reader } = await connectTls(null));
      await expectResponse([220]);
      ehloResp = await sendCommand(`EHLO ${ehloDomain}`, [250]);
    } else if (tlsMode === 'starttls') {
      const plainSock = await connectPlain();
      reader = attachReader(plainSock, getTimeoutError);
      await expectResponse([220]);
      const preTlsEhlo = await sendCommand(`EHLO ${ehloDomain}`, [250]);
      const hasStartTls = preTlsEhlo.lines.some((line) => /^250[- ]STARTTLS\b/i.test(line));
      if (!hasStartTls) {
        throw new Error('SMTP server does not advertise STARTTLS');
      }
      await sendCommand('STARTTLS', [220]);
      reader.detach();
      reader = null;
      ({ reader } = await connectTls(plainSock));
      ehloResp = await sendCommand(`EHLO ${ehloDomain}`, [250]);
    } else {
      const plainSock = await connectPlain();
      reader = attachReader(plainSock, getTimeoutError);
      await expectResponse([220]);
      ehloResp = await sendCommand(`EHLO ${ehloDomain}`, [250]);
    }

    if (hasUser) {
      const authMechs = parseAuthMechanisms(ehloResp.lines);
      const usePlain = authMechs.has('PLAIN') || (!authMechs.has('LOGIN') && authMechs.size === 0);
      if (usePlain) {
        const token = Buffer.from(`\0${smtpConfig.user}\0${smtpConfig.pass}`, 'utf8').toString('base64');
        await sendCommand(`AUTH PLAIN ${token}`, [235], { redact: true });
      } else if (authMechs.has('LOGIN')) {
        await sendCommand('AUTH LOGIN', [334], { redact: true });
        await sendCommand(Buffer.from(smtpConfig.user, 'utf8').toString('base64'), [334], { redact: true });
        await sendCommand(Buffer.from(smtpConfig.pass, 'utf8').toString('base64'), [235], { redact: true });
      } else {
        throw new Error('SMTP server does not support AUTH PLAIN or AUTH LOGIN');
      }
    }

    await sendCommand(`MAIL FROM:<${fromAddr}>`, [250]);
    await sendCommand(`RCPT TO:<${toAddr}>`, [250, 251]);
    await sendCommand('DATA', [354]);

    const headers = [
      `From: ${fromHeader}`,
      `To: ${toHeader}`,
      `Subject: ${encodedSubject}`,
      `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit',
    ].join('\r\n');

    const normalizedBody = message.text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n');
    const dotStuffed = normalizedBody.replace(/(^|\r\n)\./g, '$1..');
    const terminator = dotStuffed.endsWith('\r\n') ? '.\r\n' : '\r\n.\r\n';

    await writeRaw(`${headers}\r\n\r\n${dotStuffed}${terminator}`);
    await expectResponse([250]);

    try {
      await sendCommand('QUIT', [221]);
    } catch {
      // Best-effort QUIT after message acceptance (250).
    }
  } catch (err) {
    throw sanitizeError(err, secretsToRedact);
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (reader) {
      reader.detach();
      reader = null;
    }
    if (activeSocket) {
      activeSocket.on('error', () => {});
      if (!activeSocket.destroyed) {
        activeSocket.destroy();
      }
    }
  }
}
