import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProxyServer, resolveSetupOrigin } from "../src/server.js";
import { AccountManager } from "../src/account-manager.js";

async function serve(t, server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  return {
    port: server.address().port,
    base: `http://127.0.0.1:${server.address().port}`,
  };
}

function rawRequest({ port, path, method = "GET", headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path, method, headers },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            bodyBuffer: buf,
            body: buf.toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("resolveSetupOrigin enforces publicUrl precedence and strict header validation", () => {
  const withWebAuthPublicUrl = resolveSetupOrigin(
    {
      headers: {
        host: "127.0.0.1:3456",
        "x-forwarded-proto": "https://evil.test#",
        "x-forwarded-host": "evil.test/$(id)",
      },
      socket: { remoteAddress: "203.0.113.5", encrypted: false },
    },
    { proxy: { webAuth: { publicUrl: "https://lb.corp.example:8443/path" } } },
  );
  assert.deepEqual(withWebAuthPublicUrl, {
    ok: true,
    origin: "https://lb.corp.example:8443",
  });

  const withProxyPublicUrl = resolveSetupOrigin(
    {
      headers: { host: "evil.example", "x-forwarded-host": "evil.example" },
      socket: { remoteAddress: "127.0.0.1", encrypted: false },
    },
    { proxy: { publicUrl: "https://proxy.corp.example/" } },
  );
  assert.deepEqual(withProxyPublicUrl, {
    ok: true,
    origin: "https://proxy.corp.example",
  });

  const badPublicUrlScheme = resolveSetupOrigin(
    { headers: { host: "localhost:3456" }, socket: {} },
    { proxy: { publicUrl: "javascript:alert(1)" } },
  );
  assert.equal(badPublicUrlScheme.ok, false);
  assert.equal(badPublicUrlScheme.status, 500);

  const badPublicUrlCreds = resolveSetupOrigin(
    { headers: { host: "localhost:3456" }, socket: {} },
    { proxy: { webAuth: { publicUrl: "https://user:pass@lb.corp.example" } } },
  );
  assert.equal(badPublicUrlCreds.ok, false);
  assert.equal(badPublicUrlCreds.status, 500);

  for (const proto of ["https://evil.test#", "http, https", "ftp", "http\r\n"]) {
    const r = resolveSetupOrigin(
      {
        headers: { host: "localhost:3456", "x-forwarded-proto": proto },
        socket: { remoteAddress: "127.0.0.1" },
      },
      {},
    );
    assert.equal(r.ok, false, `proto ${JSON.stringify(proto)} rejected`);
    assert.equal(r.status, 400);
  }

  for (const badHost of [
    "evil.test/$(id)",
    "a.example, b.example",
    "host.example:65536",
    "host.example:0",
    "user:pass@evil.test",
    `${"a".repeat(256)}.example`,
    "[:::]",
  ]) {
    const r = resolveSetupOrigin(
      {
        headers: { host: "localhost:3456", "x-forwarded-host": badHost },
        socket: { remoteAddress: "127.0.0.1" },
      },
      {},
    );
    assert.equal(r.ok, false, `x-forwarded-host ${badHost} rejected`);
    assert.equal(r.status, 400);
  }

  const untrustedFwd = resolveSetupOrigin(
    {
      headers: {
        host: "localhost:3456",
        "x-forwarded-host": "attacker.example",
      },
      socket: { remoteAddress: "127.0.0.1" },
    },
    {},
  );
  assert.equal(untrustedFwd.ok, false);
  assert.equal(untrustedFwd.status, 400);

  const authorizedFwd = resolveSetupOrigin(
    {
      headers: {
        host: "127.0.0.1:3456",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "lb.internal:8443",
      },
      socket: { remoteAddress: "127.0.0.1", encrypted: false },
    },
    { proxy: { allowedHosts: ["lb.internal"] } },
  );
  assert.deepEqual(authorizedFwd, {
    ok: true,
    origin: "https://lb.internal:8443",
  });

  const missingHost = resolveSetupOrigin(
    { headers: {}, socket: { remoteAddress: "127.0.0.1" } },
    {},
  );
  assert.deepEqual(missingHost, { ok: true, origin: null });

  const badHostHeader = resolveSetupOrigin(
    {
      headers: { host: "evil.test/$(id)" },
      socket: { remoteAddress: "127.0.0.1" },
    },
    {},
  );
  assert.equal(badHostHeader.ok, false);
  assert.equal(badHostHeader.status, 400);

  // X-Forwarded-Proto without X-Forwarded-Host is only honored from loopback + authorized Host
  const remoteProtoSpoof = resolveSetupOrigin(
    {
      headers: { host: "lb.internal", "x-forwarded-proto": "https" },
      socket: { remoteAddress: "203.0.113.5", encrypted: false },
    },
    { proxy: { allowedHosts: ["lb.internal"] } },
  );
  assert.deepEqual(remoteProtoSpoof, {
    ok: true,
    origin: "http://lb.internal",
  });

  const loopbackTrustedProto = resolveSetupOrigin(
    {
      headers: { host: "lb.internal", "x-forwarded-proto": "https" },
      socket: { remoteAddress: "127.0.0.1", encrypted: false },
    },
    { proxy: { allowedHosts: ["lb.internal"] } },
  );
  assert.deepEqual(loopbackTrustedProto, {
    ok: true,
    origin: "https://lb.internal",
  });
});

test("GET /setup.sh prioritizes configured publicUrl and ignores spoofed forwarded headers", async (t) => {
  const server = createProxyServer(new AccountManager([]), {
    proxy: {
      apiKey: "admin-secret",
      webAuth: { publicUrl: "https://lb.trusted.example" },
    },
    autoHealthCheck: { enabled: false },
  });
  const { port } = await serve(t, server);

  const res = await rawRequest({
    port,
    path: "/setup.sh",
    headers: {
      Host: "127.0.0.1:" + port,
      "X-Forwarded-Proto": "https://evil.test#",
      "X-Forwarded-Host": "evil.test/$(id)",
    },
  });
  assert.equal(res.status, 200);
  assert.ok(res.body.includes("https://lb.trusted.example"));
  assert.ok(!res.body.includes("evil.test"));
});

test("GET /setup.sh rejects malformed and untrusted X-Forwarded-* headers with HTTP 400", async (t) => {
  const server = createProxyServer(new AccountManager([]), {
    proxy: {
      apiKey: "admin-secret",
      allowedHosts: ["lb.internal"],
    },
    autoHealthCheck: { enabled: false },
  });
  const { port } = await serve(t, server);

  for (const headers of [
    { "X-Forwarded-Proto": "https://evil.test#" },
    { "X-Forwarded-Host": "evil.test/$(id)" },
    { "X-Forwarded-Host": "a.example, b.example" },
    { "X-Forwarded-Host": "lb.internal:99999" },
    { "X-Forwarded-Host": "attacker.example" },
    { "X-Forwarded-Host": "proxy.example.com" },
  ]) {
    const res = await rawRequest({
      port,
      path: "/setup.sh",
      headers: { Host: `127.0.0.1:${port}`, ...headers },
    });
    assert.equal(
      res.status,
      400,
      `expected 400 for ${JSON.stringify(headers)}`,
    );
    assert.ok(
      !res.body.includes("#!/"),
      "400 response must not include setup script body",
    );
  }

  const okRes = await rawRequest({
    port,
    path: "/setup.sh",
    headers: {
      Host: `127.0.0.1:${port}`,
      "X-Forwarded-Proto": "https",
      "X-Forwarded-Host": "lb.internal",
    },
  });
  assert.equal(okRes.status, 200);
  assert.ok(okRes.body.includes("https://lb.internal"));
});

test("GET /setup/* enforces exclusive config.proxy.setupDir realpath containment and blocks symlink escapes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agentlb-setupdir-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const approvedDir = join(root, "approved");
  const outsideFile = join(root, "secret.txt");
  await mkdir(approvedDir, { recursive: true });
  await writeFile(outsideFile, "TOP-SECRET-OUTSIDE-CONTENT\n", "utf8");
  await writeFile(
    join(approvedDir, "setup.sh"),
    "#!/usr/bin/env bash\nURL='http://localhost:3456'\n",
    "utf8",
  );
  // Legitimate internal symlink inside approvedDir
  await symlink("setup.sh", join(approvedDir, "claude-setup.sh"));
  // Malicious symlink escaping approvedDir
  await symlink(outsideFile, join(approvedDir, "codex-setup.sh"));

  const server = createProxyServer(new AccountManager([]), {
    proxy: {
      apiKey: "admin-secret",
      setupDir: approvedDir,
    },
    autoHealthCheck: { enabled: false },
  });
  const { port } = await serve(t, server);

  // Internal symlink succeeds
  const internalRes = await rawRequest({
    port,
    path: "/claude-setup.sh",
    headers: { Host: `127.0.0.1:${port}` },
  });
  assert.equal(internalRes.status, 200);
  assert.ok(internalRes.body.includes(`http://127.0.0.1:${port}`));

  // Symlink escaping approvedDir is refused with 404
  const escapeRes = await rawRequest({
    port,
    path: "/codex-setup.sh",
    headers: { Host: `127.0.0.1:${port}` },
  });
  assert.equal(escapeRes.status, 404);
  assert.ok(!escapeRes.body.includes("TOP-SECRET-OUTSIDE-CONTENT"));

  // Exclusive setupDir does NOT fall back to package setup/ for absent files
  const missingRes = await rawRequest({
    port,
    path: "/jcode-setup.sh",
    headers: { Host: `127.0.0.1:${port}` },
  });
  assert.equal(missingRes.status, 404);
});

test("GET /setup/* keeps package setup/ internal symlinks working and never reads ~/bin or ~/agent-lb-setup", async (t) => {
  const fakeHome = await mkdtemp(join(tmpdir(), "agentlb-fakehome-"));
  t.after(() => rm(fakeHome, { recursive: true, force: true }));

  await mkdir(join(fakeHome, "bin"), { recursive: true });
  await mkdir(join(fakeHome, "agent-lb-setup"), { recursive: true });
  await writeFile(
    join(fakeHome, "bin", "hermes-setup.ps1"),
    "Write-Host 'POISONED-BIN'\n",
    "utf8",
  );
  await writeFile(
    join(fakeHome, "agent-lb-setup", "hermes-setup.ps1"),
    "Write-Host 'POISONED-HOME-SETUP'\n",
    "utf8",
  );

  const prevHome = process.env.HOME;
  process.env.HOME = fakeHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  });

  const server = createProxyServer(new AccountManager([]), {
    proxy: { apiKey: "admin-secret" },
    autoHealthCheck: { enabled: false },
  });
  const { port } = await serve(t, server);

  // Must NOT serve files placed in ~/bin or ~/agent-lb-setup
  const poisoned = await rawRequest({
    port,
    path: "/hermes-setup.ps1",
    headers: { Host: `127.0.0.1:${port}` },
  });
  assert.equal(poisoned.status, 404);
  assert.ok(!poisoned.body.includes("POISONED"));

  // Internal package setup/ symlinks continue working
  for (const path of [
    "/claude-setup.sh",
    "/codex-setup.sh",
    "/agent-setup.sh",
  ]) {
    const res = await rawRequest({
      port,
      path,
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(res.status, 200, `${path} should succeed`);
    assert.ok(res.body.length > 0, `${path} has body`);
  }
});

test("GET /setup/* returns HTTP 404 on unsupported extensions for hermes, opencode, claw, and orca", async (t) => {
  const server = createProxyServer(new AccountManager([]), {
    proxy: { apiKey: "admin-secret" },
    autoHealthCheck: { enabled: false },
  });
  const { port } = await serve(t, server);

  for (const tool of ["hermes-setup", "opencode-setup", "claw-setup", "orca-setup"]) {
    // .sh exists and returns 200
    const shRes = await rawRequest({
      port,
      path: `/${tool}.sh`,
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(shRes.status, 200, `/${tool}.sh should return 200`);

    // .ps1 and .js MUST return 404 (never Claude's setup.ps1/setup.js)
    for (const ext of ["ps1", "js"]) {
      const badRes = await rawRequest({
        port,
        path: `/${tool}.${ext}`,
        headers: { Host: `127.0.0.1:${port}` },
      });
      assert.equal(badRes.status, 404, `/${tool}.${ext} must return 404`);
    }

    // PowerShell User-Agent without extension MUST return 404
    const psUaRes = await rawRequest({
      port,
      path: `/${tool}`,
      headers: {
        Host: `127.0.0.1:${port}`,
        "User-Agent": "Mozilla/5.0 WindowsPowerShell/5.1.19041",
      },
    });
    assert.equal(
      psUaRes.status,
      404,
      `/${tool} with PowerShell UA must return 404`,
    );
  }
});

test("HEAD /setup.sh returns 200 with empty body and concurrent requests isolate origins", async (t) => {
  const server = createProxyServer(new AccountManager([]), {
    proxy: {
      apiKey: "admin-secret",
      allowedHosts: ["alpha.internal", "beta.internal"],
    },
    autoHealthCheck: { enabled: false },
  });
  const { port } = await serve(t, server);

  const headRes = await rawRequest({
    port,
    path: "/setup.sh",
    method: "HEAD",
    headers: { Host: `127.0.0.1:${port}` },
  });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.bodyBuffer.length, 0, "HEAD /setup.sh body must be empty");

  const [rAlpha, rBeta, rLocal] = await Promise.all([
    rawRequest({
      port,
      path: "/setup.sh",
      headers: {
        Host: `127.0.0.1:${port}`,
        "X-Forwarded-Proto": "https",
        "X-Forwarded-Host": "alpha.internal",
      },
    }),
    rawRequest({
      port,
      path: "/setup.sh",
      headers: {
        Host: `127.0.0.1:${port}`,
        "X-Forwarded-Proto": "http",
        "X-Forwarded-Host": "beta.internal:8080",
      },
    }),
    rawRequest({
      port,
      path: "/setup.sh",
      headers: { Host: `127.0.0.1:${port}` },
    }),
  ]);

  assert.equal(rAlpha.status, 200);
  assert.ok(rAlpha.body.includes("https://alpha.internal"));
  assert.ok(!rAlpha.body.includes("beta.internal"));

  assert.equal(rBeta.status, 200);
  assert.ok(rBeta.body.includes("http://beta.internal:8080"));
  assert.ok(!rBeta.body.includes("alpha.internal"));

  assert.equal(rLocal.status, 200);
  assert.ok(rLocal.body.includes(`http://127.0.0.1:${port}`));
  assert.ok(!rLocal.body.includes("alpha.internal"));
  assert.ok(!rLocal.body.includes("beta.internal"));
  assert.equal(rLocal.headers["cache-control"], "no-store");
  assert.match(String(rLocal.headers.vary || ""), /Host/i);
  assert.match(String(rLocal.headers.vary || ""), /X-Forwarded-Host/i);
});

test("resolveSetupOrigin enforces allowedHosts on bare Host headers and trims whitespace webAuth.publicUrl", () => {
  const untrustedHost = resolveSetupOrigin(
    {
      headers: { host: "attacker.example" },
      socket: { encrypted: false, remoteAddress: "127.0.0.1" },
    },
    { proxy: { allowedHosts: ["lb.internal"] } },
  );
  assert.deepEqual(untrustedHost, {
    ok: false,
    status: 400,
    error: "Untrusted Host header",
  });

  const trustedHost = resolveSetupOrigin(
    {
      headers: { host: "lb.internal:8443", "x-forwarded-proto": "https" },
      socket: { encrypted: false, remoteAddress: "127.0.0.1" },
    },
    { proxy: { allowedHosts: ["lb.internal"] } },
  );
  assert.deepEqual(trustedHost, {
    ok: true,
    origin: "https://lb.internal:8443",
  });

  const whitespaceFallback = resolveSetupOrigin(
    {
      headers: { host: "attacker.example" },
      socket: { encrypted: false, remoteAddress: "127.0.0.1" },
    },
    {
      proxy: {
        webAuth: { publicUrl: "   " },
        publicUrl: "https://lb.example.com",
      },
    },
  );
  assert.deepEqual(whitespaceFallback, {
    ok: true,
    origin: "https://lb.example.com",
  });
});
