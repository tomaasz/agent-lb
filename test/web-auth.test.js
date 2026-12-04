import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { readFile } from 'node:fs/promises';
import { generateCertChain } from '../src/x509.js';
import {
  createSessionToken,
  serializeSessionCookie,
  serializeLogoutCookie,
  verifySession,
  verifyPassword,
  verifyPasswordDetailed,
  hashPassword,
  migrateLegacyPasswordHash,
  isLegacyBcryptHash,
  shouldUseSecureCookie,
  resolvePublicUrl,
  resolveSmtpConfig,
  sendEmail,
  requestPasswordReset,
  completePasswordReset,
} from '../src/web-auth.js';

test('Session cookie creation and verification', () => {
  const secret = 'super-secret-key-12345';
  const cookie = serializeSessionCookie('tomaasz', secret, 3600);
  assert.match(cookie, /agentlb_session=/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Lax/);

  // Extract cookie value for request header
  const cookieHeader = cookie.split(';')[0];
  const res = verifySession(cookieHeader, secret);
  assert.equal(res.valid, true);
  assert.equal(res.username, 'tomaasz');

  // Tampered cookie fails
  const tampered = cookieHeader + 'abc';
  const resTampered = verifySession(tampered, secret);
  assert.equal(resTampered.valid, false);

  // Wrong secret fails
  const resWrongKey = verifySession(cookieHeader, 'wrong-secret');
  assert.equal(resWrongKey.valid, false);

  // Expired cookie
  const expiredToken = createSessionToken('tomaasz', secret, -10);
  const resExpired = verifySession(`agentlb_session=${expiredToken}`, secret);
  assert.equal(resExpired.valid, false);
});

test('Logout cookie serialization', () => {
  const logout = serializeLogoutCookie();
  assert.match(logout, /agentlb_session=;/);
  assert.match(logout, /Expires=Thu, 01 Jan 1970/);
});

test('Password verification with fallback API key', async () => {
  const apiKey = 'tc-master-admin-token-test';
  assert.equal(await verifyPassword(apiKey, null, apiKey), true);
  assert.equal(await verifyPassword('wrong-key', null, apiKey), false);
  assert.equal(await verifyPassword('', null, apiKey), false);
});

test('Password verification with bcrypt hash', async () => {
  const testHash = '$2b$12$/8fNK1u.RKEur36.134sluPNnyoTBWgE4bZlrBfpQmJ9eORa97RVm'; // generated for 'test123'
  assert.equal(await verifyPassword('test123', testHash, 'fallback-key'), true);
  assert.equal(await verifyPassword('wrong', testHash, 'fallback-key'), false);
});

test('Password reset validation and completion', async () => {
  const invalid = await completePasswordReset('non-existent-code', 'newpassword123');
  assert.equal(invalid.ok, false);
});

test('Native scrypt hashPassword format, policy enforcement, and verification', async () => {
  await assert.rejects(() => hashPassword('short-11-ch'), /at least 12 characters/);
  await assert.rejects(() => hashPassword('x'.repeat(73)), /72 UTF-8 bytes/);

  const hash = await hashPassword('a-strong-password-123');
  assert.match(hash, /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  const parts = hash.split('$');
  assert.equal(Buffer.from(parts[4], 'base64url').length, 16);
  assert.equal(Buffer.from(parts[5], 'base64url').length, 64);

  const hash2 = await hashPassword('a-strong-password-123');
  assert.notEqual(hash, hash2, 'each hash must use a fresh random salt');

  assert.equal(await verifyPassword('a-strong-password-123', hash), true);
  assert.equal(await verifyPassword('wrong-password-12345', hash), false);

  const detailed = await verifyPasswordDetailed('a-strong-password-123', hash, 'fallback-key');
  assert.deepEqual(detailed, { ok: true, matchedBy: 'scrypt', needsMigration: false });

  const wrongDetailed = await verifyPasswordDetailed('wrong-password-12345', hash, 'fallback-key');
  assert.deepEqual(wrongDetailed, { ok: false, matchedBy: null, needsMigration: false });
});

test('verifyPasswordDetailed rejects malformed or DoS-parameter scrypt hashes', async () => {
  const valid = await hashPassword('a-strong-password-123');
  const [, , , , salt, dk] = valid.split('$');
  const malformed = [
    'scrypt$16384$8$1$onlyfiveparts',
    `scrypt$512$8$1$${salt}$${dk}`,          // N < 1024
    `scrypt$131072$8$1$${salt}$${dk}`,       // N > 65536
    `scrypt$10000$8$1$${salt}$${dk}`,        // N not power of 2
    `scrypt$65536$8$1$${salt}$${dk}`,        // 128 * N * r = 64 MiB > 32 MiB
    `scrypt$16384$0$1$${salt}$${dk}`,        // r < 1
    `scrypt$16384$33$1$${salt}$${dk}`,       // r > 32
    `scrypt$16384$8$0$${salt}$${dk}`,        // p < 1
    `scrypt$16384$8$9$${salt}$${dk}`,        // p > 8
    `scrypt$16384$8$1$not+base64url!$${dk}`, // invalid base64url salt
    `scrypt$16384$8$1$${salt}$bad+dk=`,      // invalid base64url dk
    `scrypt$16384$8$1$AAAA$${dk}`,           // salt < 8 bytes
    `scrypt$16384$8$1$${salt}$AAAA`,         // dk < 16 bytes
  ];
  for (const bad of malformed) {
    const res = await verifyPasswordDetailed('a-strong-password-123', bad);
    assert.deepEqual(res, { ok: false, matchedBy: null, needsMigration: false }, `should reject: ${bad}`);
  }
});

test('verifyPasswordDetailed distinguishes scrypt, legacy bcrypt, and apiKey without migrating apiKey', async () => {
  const legacyHash = '$2b$12$/8fNK1u.RKEur36.134sluPNnyoTBWgE4bZlrBfpQmJ9eORa97RVm';
  assert.equal(isLegacyBcryptHash(legacyHash), true);
  assert.equal(isLegacyBcryptHash('$2a$10$abcdefghijklmnopqrstuv'), true);
  assert.equal(isLegacyBcryptHash('scrypt$16384$8$1$aa$bb'), false);

  // Matching fallbackApiKey must NEVER trigger migration even when a legacy $2b$ hash exists
  let legacyCalled = false;
  const apiRes = await verifyPasswordDetailed('master-api-key', legacyHash, 'master-api-key', {
    runLegacyBcrypt: async () => { legacyCalled = true; return true; },
  });
  assert.deepEqual(apiRes, { ok: true, matchedBy: 'apiKey', needsMigration: false });
  assert.equal(legacyCalled, false);

  // Matching legacy bcrypt sets needsMigration: true
  const bcryptRes = await verifyPasswordDetailed('test123', legacyHash, 'master-api-key', {
    runLegacyBcrypt: async (cand, h) => cand === 'test123' && h === legacyHash,
  });
  assert.deepEqual(bcryptRes, { ok: true, matchedBy: 'bcrypt', needsMigration: true });

  // migrateLegacyPasswordHash supports pre-existing <12-char legacy passwords
  const migrated = await migrateLegacyPasswordHash('test123');
  assert.match(migrated, /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  const afterMigrate = await verifyPasswordDetailed('test123', migrated, 'master-api-key');
  assert.deepEqual(afterMigrate, { ok: true, matchedBy: 'scrypt', needsMigration: false });
});

test('verifyPasswordDetailed warns gracefully without crashing when python3 or bcrypt is unavailable', async () => {
  const legacyHash = '$2b$12$/8fNK1u.RKEur36.134sluPNnyoTBWgE4bZlrBfpQmJ9eORa97RVm';
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const enoentRes = await verifyPasswordDetailed('test123', legacyHash, 'other-key', {
      runLegacyBcrypt: async () => {
        const err = new Error('spawn python3 ENOENT');
        err.code = 'ENOENT';
        throw err;
      },
    });
    assert.deepEqual(enoentRes, { ok: false, matchedBy: null, needsMigration: false });

    const missingModRes = await verifyPasswordDetailed('test123', legacyHash, 'other-key', {
      runLegacyBcrypt: async () => {
        throw new Error("ModuleNotFoundError: No module named 'bcrypt'");
      },
    });
    assert.deepEqual(missingModRes, { ok: false, matchedBy: null, needsMigration: false });
  } finally {
    console.warn = origWarn;
  }
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /python3 \+ bcrypt/);
  assert.match(warnings[1], /python3 \+ bcrypt/);
});

test('shouldUseSecureCookie adapts to TLS, publicUrl, trusted proxies, and plain HTTP', () => {
  const emptyEnv = {};

  // Direct TLS socket
  assert.equal(shouldUseSecureCookie({ socket: { encrypted: true, remoteAddress: '192.168.1.50' }, headers: {} }, {}, { env: emptyEnv }), true);

  // Configured HTTPS publicUrl (webAuth.publicUrl, proxy.publicUrl, env AGENT_LB_PUBLIC_URL)
  assert.equal(shouldUseSecureCookie({ socket: { remoteAddress: '192.168.1.50' }, headers: {} }, { proxy: { webAuth: { publicUrl: 'https://lb.example.test' } } }, { env: emptyEnv }), true);
  assert.equal(shouldUseSecureCookie({ socket: { remoteAddress: '192.168.1.50' }, headers: {} }, { proxy: { publicUrl: 'https://lb.example.test' } }, { env: emptyEnv }), true);
  assert.equal(shouldUseSecureCookie({ socket: { remoteAddress: '192.168.1.50' }, headers: {} }, {}, { env: { AGENT_LB_PUBLIC_URL: 'https://lb.example.test' } }), true);

  // HTTP publicUrl does not force Secure
  assert.equal(shouldUseSecureCookie({ socket: { remoteAddress: '192.168.1.50' }, headers: {} }, { proxy: { webAuth: { publicUrl: 'http://192.168.1.10:8080' } } }, { env: emptyEnv }), false);

  // Loopback peer with X-Forwarded-Proto: https or Forwarded: proto=https
  assert.equal(shouldUseSecureCookie({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-proto': 'https, http' } }, {}, { env: emptyEnv }), true);
  assert.equal(shouldUseSecureCookie({ socket: { remoteAddress: '::1' }, headers: { forwarded: 'for=198.51.100.1;proto=https;by=127.0.0.1' } }, {}, { env: emptyEnv }), true);
  assert.equal(shouldUseSecureCookie({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { 'x-forwarded-proto': 'http' } }, {}, { env: emptyEnv }), false);

  // Trusted proxy callback receives config.proxy.trustedProxies, explicit trustedProxies, or env.AGENT_LB_TRUSTED_PROXIES
  let seenTrustedArgs = [];
  const isTrustedProxy = (addr, list) => {
    seenTrustedArgs.push({ addr, list });
    return addr === '10.0.0.5' && Boolean(list);
  };
  assert.equal(
    shouldUseSecureCookie(
      { socket: { remoteAddress: '10.0.0.5' }, headers: { 'x-forwarded-proto': 'https' } },
      { proxy: { trustedProxies: ['10.0.0.0/8'] } },
      { isTrustedProxy, env: emptyEnv }
    ),
    true
  );
  assert.equal(
    shouldUseSecureCookie(
      { socket: { remoteAddress: '10.0.0.5' }, headers: { 'x-forwarded-proto': 'https' } },
      {},
      { isTrustedProxy, trustedProxies: ['10.0.0.5/32'], env: emptyEnv }
    ),
    true
  );
  assert.equal(
    shouldUseSecureCookie(
      { socket: { remoteAddress: '10.0.0.5' }, headers: { forwarded: 'proto="https"' } },
      {},
      { isTrustedProxy, env: { AGENT_LB_TRUSTED_PROXIES: '10.0.0.0/8' } }
    ),
    true
  );
  assert.deepEqual(seenTrustedArgs, [
    { addr: '10.0.0.5', list: ['10.0.0.0/8'] },
    { addr: '10.0.0.5', list: ['10.0.0.5/32'] },
    { addr: '10.0.0.5', list: '10.0.0.0/8' },
  ]);

  // Untrusted peer spoofing X-Forwarded-Proto or Forwarded is ignored
  assert.equal(shouldUseSecureCookie({ socket: { remoteAddress: '198.51.100.77' }, headers: { 'x-forwarded-proto': 'https', forwarded: 'proto=https' } }, {}, { isTrustedProxy, env: emptyEnv }), false);

  // Plain HTTP LAN / Tailnet IP returns false
  assert.equal(shouldUseSecureCookie({ socket: { remoteAddress: '100.64.10.20' }, headers: {} }, {}, { env: emptyEnv }), false);
});

test('Cookie serialization supports { secure: false } while defaulting to Secure', () => {
  const secret = 'super-secret-key-12345';
  const secureSession = serializeSessionCookie('admin', secret, 3600);
  assert.match(secureSession, /; Secure;/);

  const plainSession = serializeSessionCookie('admin', secret, 3600, { secure: false });
  assert.doesNotMatch(plainSession, /Secure/);
  assert.match(plainSession, /HttpOnly/);
  assert.match(plainSession, /SameSite=Lax/);
  assert.equal(verifySession(plainSession.split(';')[0], secret).valid, true);

  const secureLogout = serializeLogoutCookie();
  assert.match(secureLogout, /; Secure;/);

  const plainLogout = serializeLogoutCookie({ secure: false });
  assert.doesNotMatch(plainLogout, /Secure/);
  assert.match(plainLogout, /HttpOnly/);
  assert.match(plainLogout, /Expires=Thu, 01 Jan 1970/);
});

test('resolvePublicUrl enforces HTTPS, precedence, env fallback, and fail-closed validation', () => {
  assert.equal(resolvePublicUrl({}, {}).ok, false);
  assert.equal(resolvePublicUrl({ proxy: { webAuth: { publicUrl: 'http://insecure.example.test' } } }, {}).ok, false);
  assert.equal(resolvePublicUrl({ proxy: { webAuth: { publicUrl: 'https://user:pass@panel.example.test' } } }, {}).ok, false);
  assert.equal(resolvePublicUrl({ proxy: { webAuth: { publicUrl: 'not-a-url' } } }, {}).ok, false);

  const fromWebAuth = resolvePublicUrl(
    { proxy: { publicUrl: 'https://proxy.example.test', webAuth: { publicUrl: 'https://auth.example.test/base' } } },
    { AGENT_LB_PUBLIC_URL: 'https://env.example.test' }
  );
  assert.equal(fromWebAuth.ok, true);
  assert.equal(fromWebAuth.origin, 'https://auth.example.test');
  assert.equal(fromWebAuth.host, 'auth.example.test');

  const fromProxy = resolvePublicUrl(
    { proxy: { publicUrl: 'https://proxy.example.test' } },
    { AGENT_LB_PUBLIC_URL: 'https://env.example.test' }
  );
  assert.equal(fromProxy.ok, true);
  assert.equal(fromProxy.origin, 'https://proxy.example.test');

  const fromEnv = resolvePublicUrl({}, { AGENT_LB_PUBLIC_URL: 'https://env.example.test:8443' });
  assert.equal(fromEnv.ok, true);
  assert.equal(fromEnv.origin, 'https://env.example.test:8443');
});

test('resolveSmtpConfig resolves config, env fallbacks, port/TLS defaults, and fails closed', () => {
  assert.equal(resolveSmtpConfig({}, {}).ok, false);
  assert.equal(resolveSmtpConfig({ proxy: { webAuth: { smtp: { host: 'smtp.example.test' } } } }, {}).ok, false);
  assert.equal(resolveSmtpConfig({ proxy: { webAuth: { smtp: { from: 'noreply@example.test' } } } }, {}).ok, false);

  // Default port 587 + STARTTLS
  const basic = resolveSmtpConfig({
    proxy: { webAuth: { smtp: { host: 'smtp.example.test', from: 'noreply@example.test' } } },
  }, {});
  assert.equal(basic.ok, true);
  assert.equal(basic.smtp.port, 587);
  assert.equal(basic.smtp.tls, 'starttls');
  assert.equal(basic.smtp.rejectUnauthorized, true);
  assert.equal(basic.smtp.timeoutMs, 10000);

  // Port 465 defaults to implicit TLS
  const implicitByPort = resolveSmtpConfig({
    proxy: { webAuth: { smtp: { host: 'smtp.example.test', port: 465, from: 'noreply@example.test' } } },
  }, {});
  assert.equal(implicitByPort.ok, true);
  assert.equal(implicitByPort.smtp.tls, 'implicit');
  assert.equal(implicitByPort.smtp.port, 465);

  // tls: 'implicit' defaults to port 465
  const implicitByTls = resolveSmtpConfig({
    proxy: { webAuth: { smtp: { host: 'smtp.example.test', tls: 'implicit', from: 'noreply@example.test' } } },
  }, {});
  assert.equal(implicitByTls.ok, true);
  assert.equal(implicitByTls.smtp.port, 465);

  // Partial user/pass rejected
  assert.equal(resolveSmtpConfig({
    proxy: { webAuth: { smtp: { host: 'smtp.example.test', from: 'noreply@example.test', user: 'only-user' } } },
  }, {}).ok, false);
  assert.equal(resolveSmtpConfig({
    proxy: { webAuth: { smtp: { host: 'smtp.example.test', from: 'noreply@example.test', pass: 'only-pass' } } },
  }, {}).ok, false);

  // Invalid tls / port / timeoutMs rejected
  assert.equal(resolveSmtpConfig({
    proxy: { webAuth: { smtp: { host: 'smtp.example.test', from: 'noreply@example.test', tls: 'bogus' } } },
  }, {}).ok, false);
  assert.equal(resolveSmtpConfig({
    proxy: { webAuth: { smtp: { host: 'smtp.example.test', from: 'noreply@example.test', port: 70000 } } },
  }, {}).ok, false);
  assert.equal(resolveSmtpConfig({
    proxy: { webAuth: { smtp: { host: 'smtp.example.test', from: 'noreply@example.test', timeoutMs: 100 } } },
  }, {}).ok, false);

  // AGENT_LB_SMTP_* env fallback
  const fromEnv = resolveSmtpConfig({}, {
    AGENT_LB_SMTP_HOST: 'mail.env.test',
    AGENT_LB_SMTP_PORT: '2525',
    AGENT_LB_SMTP_TLS: 'starttls',
    AGENT_LB_SMTP_USER: 'env-user',
    AGENT_LB_SMTP_PASS: 'env-pass',
    AGENT_LB_SMTP_FROM: 'AgentLB <noreply@env.test>',
    AGENT_LB_SMTP_REJECT_UNAUTHORIZED: 'false',
    AGENT_LB_SMTP_TIMEOUT_MS: '15000',
  });
  assert.equal(fromEnv.ok, true);
  assert.deepEqual(fromEnv.smtp, {
    host: 'mail.env.test',
    port: 2525,
    tls: 'starttls',
    user: 'env-user',
    pass: 'env-pass',
    from: 'AgentLB <noreply@env.test>',
    rejectUnauthorized: false,
    timeoutMs: 15000,
  });
});

test('requestPasswordReset fails closed without publicUrl or SMTP, defaults username to admin, and sends neutral greeting', async () => {
  const savedEnv = {
    AGENT_LB_PUBLIC_URL: process.env.AGENT_LB_PUBLIC_URL,
    AGENT_LB_SMTP_HOST: process.env.AGENT_LB_SMTP_HOST,
    AGENT_LB_SMTP_FROM: process.env.AGENT_LB_SMTP_FROM,
  };
  delete process.env.AGENT_LB_PUBLIC_URL;
  delete process.env.AGENT_LB_SMTP_HOST;
  delete process.env.AGENT_LB_SMTP_FROM;
  try {
    // Missing publicUrl fails closed
    const missingUrl = await requestPasswordReset('admin', {
      proxy: { webAuth: { email: 'admin@example.test' } },
    }, { send: async () => true });
    assert.equal(missingUrl.ok, false);

    // HTTP publicUrl fails closed
    const httpUrl = await requestPasswordReset('admin', {
      proxy: { webAuth: { email: 'admin@example.test', publicUrl: 'http://panel.example.test' } },
    }, { send: async () => true });
    assert.equal(httpUrl.ok, false);

    // Missing SMTP fails closed when using default sendEmail (before user lookup)
    const missingSmtp = await requestPasswordReset('nonexistent', {
      proxy: { webAuth: { email: 'admin@example.test', publicUrl: 'https://panel.example.test' } },
    });
    assert.equal(missingSmtp.ok, false);

    // Default username is 'admin' and greeting is neutral
    let capturedBody = '';
    const okRes = await requestPasswordReset('admin', {
      proxy: { webAuth: { email: 'admin@example.test', publicUrl: 'https://panel.example.test' } },
    }, {
      send: async (_to, _subject, body) => { capturedBody = body; return true; },
    });
    assert.equal(okRes.ok, true);
    assert.match(capturedBody, /^Cześć,\n/);
    assert.match(capturedBody, /https:\/\/panel\.example\.test\/dashboard\?reset_token=/);
    assert.doesNotMatch(capturedBody, /Tomasz/i);

    // sendEmail returns false when SMTP is unconfigured
    assert.equal(await sendEmail('admin@example.test', 'Test', 'Body', {}), false);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('requestPasswordReset delivers end-to-end via sendEmail over loopback STARTTLS', async (t) => {
  const { caCertPem, leafCertPem, leafKeyPem } = generateCertChain(['localhost']);
  let receivedData = '';
  let upgradedTls = false;

  const server = net.createServer((initialSock) => {
    let sock = initialSock;
    let inData = false;
    let lineBuf = '';
    let dataBuf = '';
    const write = (l) => { if (!sock.destroyed) sock.write(`${l}\r\n`); };
    sock.on('error', () => {});

    const onData = (chunk) => {
      const s = chunk.toString('utf8');
      if (inData) {
        dataBuf += s;
        const idx = dataBuf.indexOf('\r\n.\r\n');
        if (idx !== -1) {
          inData = false;
          receivedData = dataBuf.slice(0, idx);
          dataBuf = '';
          write('250 2.0.0 OK');
        }
        return;
      }
      lineBuf += s;
      let idx;
      while ((idx = lineBuf.indexOf('\r\n')) !== -1) {
        const line = lineBuf.slice(0, idx);
        lineBuf = lineBuf.slice(idx + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO ')) {
          write('250-localhost');
          if (!upgradedTls) write('250-STARTTLS');
          write('250 OK');
        } else if (upper === 'STARTTLS') {
          write('220 Ready');
          sock.removeListener('data', onData);
          const tlsSock = new tls.TLSSocket(sock, { isServer: true, cert: leafCertPem, key: leafKeyPem });
          tlsSock.on('error', () => {});
          sock = tlsSock;
          upgradedTls = true;
          tlsSock.on('data', onData);
        } else if (upper.startsWith('MAIL FROM:') || upper.startsWith('RCPT TO:')) {
          write('250 OK');
        } else if (upper === 'DATA') {
          inData = true;
          write('354 Go ahead');
        } else if (upper === 'QUIT') {
          write('221 Bye');
          sock.end();
        }
      }
    };
    sock.on('data', onData);
    write('220 localhost ESMTP');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  const config = {
    proxy: {
      webAuth: {
        email: 'operator@example.test',
        publicUrl: 'https://selfhosted.example.test',
        smtp: {
          host: 'localhost',
          port,
          tls: 'starttls',
          from: 'AgentLB <noreply@selfhosted.example.test>',
          ca: caCertPem,
          rejectUnauthorized: true,
        },
      },
    },
  };

  const res = await requestPasswordReset('admin', config);
  assert.equal(res.ok, true);
  assert.equal(upgradedTls, true);
  assert.match(receivedData, /https:\/\/selfhosted\.example\.test\/dashboard\?reset_token=/);
  assert.match(receivedData, /Cześć,/);
});

test('src/web-auth.js contains zero hardcoded Tailnet SMTP, personal defaults, or Python smtplib', async () => {
  const src = await readFile(new URL('../src/web-auth.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /100\.96\.24\.39/);
  assert.doesNotMatch(src, /gotovalues\.com/i);
  assert.doesNotMatch(src, /gotova\.pl/i);
  assert.doesNotMatch(src, /tomaasz/i);
  assert.doesNotMatch(src, /Cześć Tomasz/i);
  assert.doesNotMatch(src, /smtplib/i);
});
