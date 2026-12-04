import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import {
  connectCdpSocket,
  findChromeBinary,
  launchBrowser,
} from "./support/cdp-browser.js";
import { AccountManager } from "../src/account-manager.js";
import { createProxyServer } from "../src/server.js";

function resolveBrowserOrSkip(t) {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    if (process.env.REQUIRE_BROWSER_TESTS === "1") {
      assert.fail("REQUIRE_BROWSER_TESTS=1 is set, but no Chromium/Chrome binary was found");
    }
    t.skip("No Chromium/Chrome binary available");
    return null;
  }
  return chromeBin;
}

function assertProcessGone(pid) {
  assert.throws(
    () => process.kill(pid, 0),
    (err) => err && err.code === "ESRCH",
    `Expected Chromium PID ${pid} to have exited (ESRCH)`,
  );
}

test("findChromeBinary honors env overrides in precedence order and ignores nonexistent or directory paths", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "agentlb-find-chrome-"));
  try {
    const fakeA = path.join(tmpDir, "chrome-a");
    const fakeB = path.join(tmpDir, "chrome-b");
    const fakeC = path.join(tmpDir, "chrome-c");
    await fsp.writeFile(fakeA, "");
    await fsp.writeFile(fakeB, "");
    await fsp.writeFile(fakeC, "");

    assert.equal(
      findChromeBinary({
        CHROME_BIN: fakeA,
        CHROMIUM_BIN: fakeB,
        PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: fakeC,
      }),
      fakeA,
    );

    assert.equal(
      findChromeBinary({
        CHROME_BIN: path.join(tmpDir, "does-not-exist"),
        CHROMIUM_BIN: fakeB,
        PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: fakeC,
      }),
      fakeB,
    );

    assert.equal(
      findChromeBinary({
        CHROME_BIN: tmpDir,
        CHROMIUM_BIN: path.join(tmpDir, "missing"),
        PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: fakeC,
      }),
      fakeC,
    );
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("connectCdpSocket rejects non-loopback hosts and non-ws schemes", () => {
  assert.throws(
    () => connectCdpSocket("ws://example.com:9222/devtools/page/1"),
    /non-loopback/i,
  );
  assert.throws(
    () => connectCdpSocket("ws://192.168.1.50:9222/devtools/page/1"),
    /non-loopback/i,
  );
  assert.throws(
    () => connectCdpSocket("http://127.0.0.1:9222/devtools/page/1"),
    /non-ws/i,
  );
  assert.throws(
    () => connectCdpSocket("wss://127.0.0.1:9222/devtools/page/1"),
    /non-ws/i,
  );
});

test("createProxyServer routes POST /agent-lb/api/agy/accounts/check to hooks.agyChecks without starting background intervals", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "agentlb-agy-hook-"));
  const apiKey = "cdp-hook-test-key";
  let startCalled = false;
  let nextResult = { busy: true, checked: 0, discarded: 0, failed: 0 };
  const calls = [];

  const account = {
    id: "agy-test-1",
    email: "test@example.com",
    enabled: true,
    status: "ready",
  };

  const agyStore = {
    data: { pinned: null, events: [] },
    catalogAccounts: () => [account],
    flush: () => {},
    list: () => [account],
    snapshot: (id) => (id === account.id ? { ...account } : null),
    history: () => [],
    events: () => [],
    models: () => [],
  };

  const agyPool = {
    busy: () => 0,
    snapshot: () => [],
    ensureHome: () => tmpDir,
    stopAll() {},
  };

  const agyModels = {
    async list() {
      return [
        { id: "gemini-3.8-flash-high", name: "Flash" },
        { id: "gemini-4-carbon-low", name: "Carbon" },
      ];
    },
    accountCatalogs: () =>
      new Map([
        [
          "agy-test-1",
          {
            available: true,
            stale: false,
            models: ["gemini-3.8-flash-high", "gemini-4-carbon-low"],
          },
        ],
      ]),
  };

  const agyChecks = {
    start() {
      startCalled = true;
    },
    async run(opts) {
      calls.push(opts);
      return nextResult;
    },
  };

  const config = {
    accounts: [],
    autoHealthCheck: { enabled: false },
    proxy: { apiKey, trustLoopback: false },
  };

  const server = createProxyServer(new AccountManager([], 0.98), config, {
    agyStore,
    agyPool,
    agyModels,
    agyChecks,
  });

  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    assert.equal(startCalled, false, "hooks.agyChecks.start() must not be called automatically");

    const busyRes = await fetch(`${baseUrl}/agent-lb/api/agy/accounts/check`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
      },
      body: JSON.stringify({ id: "agy-test-1" }),
    });
    assert.equal(busyRes.status, 409);
    const busyBody = await busyRes.json();
    assert.equal(busyBody.ok, false);
    assert.equal(busyBody.busy, true);
    assert.equal(busyBody.error, "AGY check already running");

    nextResult = { busy: false, checked: 1, discarded: 0, failed: 0 };
    const okRes = await fetch(`${baseUrl}/agent-lb/api/agy/accounts/check`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
      },
      body: JSON.stringify({ id: "agy-test-1" }),
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.ok, true);
    assert.equal(okBody.busy, false);
    assert.equal(okBody.checked, 1);

    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], { id: "agy-test-1", force: true, source: "manual" });
    assert.deepEqual(calls[1], { id: "agy-test-1", force: true, source: "manual" });
    assert.equal(startCalled, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("launchBrowser drives live headless Chromium, captures DOM/network/CSP violations, and tears down cleanly", async (t) => {
  const chromeBin = resolveBrowserOrSkip(t);
  if (!chromeBin) return;

  const okScript = `
    document.getElementById("go").addEventListener("click", async () => {
      const val = document.getElementById("in").value;
      const res = await fetch("/ping");
      const data = await res.json();
      document.getElementById("out").textContent = val + ":" + data.pong;
    });
  `;
  const okScriptHash = crypto.createHash("sha256").update(okScript).digest("base64");

  const httpServer = http.createServer((req, res) => {
    if (req.url === "/ok") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; script-src 'sha256-${okScriptHash}'; connect-src 'self'`,
      });
      res.end(`<!doctype html>
        <html>
          <body>
            <input id="in" type="text" />
            <button id="go" type="button">Go</button>
            <div id="out"></div>
            <script>${okScript}</script>
          </body>
        </html>`);
      return;
    }

    if (req.url === "/ping") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ pong: "ok" }));
      return;
    }

    if (req.url === "/csp-fail") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; script-src 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='",
      });
      res.end(`<!doctype html>
        <html>
          <body>
            <script>window.__blocked = true;</script>
          </body>
        </html>`);
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = httpServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let browser;
  try {
    browser = await launchBrowser({ chromeBin });
    assert.ok(Number.isInteger(browser.pid) && browser.pid > 0);
    assert.ok(fs.existsSync(browser.userDataDir));

    const page = await browser.openPage();
    await page.goto(`${baseUrl}/ok`);
    await page.fill("#in", "hello-cdp");
    await page.click("#go");
    await page.waitFor("document.getElementById('out').textContent === 'hello-cdp:ok'");

    const outText = await page.evaluate("document.getElementById('out').textContent");
    assert.equal(outText, "hello-cdp:ok");

    const requests = page.getRequests();
    assert.ok(
      requests.some((r) => r.url.endsWith("/ping") && r.method === "GET"),
      "Expected GET /ping to be recorded in network requests",
    );
    page.clearRequests();
    assert.equal(page.getRequests().length, 0);

    const okViolations = await page.getCspViolations();
    assert.equal(okViolations.length, 0, `Expected 0 CSP violations on /ok, got: ${JSON.stringify(okViolations)}`);
    assert.equal(page.getPageErrors().length, 0);
    assert.equal(page.getConsoleErrors().length, 0);

    const cspPage = await browser.openPage();
    await cspPage.goto(`${baseUrl}/csp-fail`);
    const blockedRan = await cspPage.evaluate("Boolean(window.__blocked)");
    assert.equal(blockedRan, false, "Unhashed inline script must be blocked by strict CSP");

    await cspPage.waitFor("Array.isArray(window.__cspViolations) && window.__cspViolations.length >= 1", 5000);
    const cspViolations = await cspPage.getCspViolations();
    assert.ok(cspViolations.length >= 1, "Expected at least one CSP violation on /csp-fail");

    const { pid, userDataDir } = browser;
    await browser.close();
    browser = null;

    assert.equal(fs.existsSync(userDataDir), false, "userDataDir must be removed after browser.close()");
    assertProcessGone(pid);
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

test("launchBrowser RFC 6455 loopback fallback executes CDP and handles multi-KB messages cleanly", async (t) => {
  const chromeBin = resolveBrowserOrSkip(t);
  if (!chromeBin) return;

  let browser;
  try {
    browser = await launchBrowser({ chromeBin, forceWebSocketFallback: true });
    const page = await browser.openPage();
    assert.equal(page.usingFallbackWebSocket, true);

    const sum = await page.evaluate("1 + 41");
    assert.equal(sum, 42);

    // Exercise 16-bit (>=126 bytes) and 64-bit (>=65536 bytes) RFC 6455 frame lengths.
    const mediumInput = "M".repeat(16_384);
    const mediumEcho = await page.evaluate(`(${JSON.stringify(mediumInput)}).length`);
    assert.equal(mediumEcho, 16_384);

    const largeReturn = await page.evaluate("'L'.repeat(70000)");
    assert.equal(largeReturn.length, 70_000);
    assert.equal(largeReturn[0], "L");
    assert.equal(largeReturn[69_999], "L");

    const largeInput = "X".repeat(70_000);
    const largeInputLen = await page.evaluate(`(${JSON.stringify(largeInput)}).length`);
    assert.equal(largeInputLen, 70_000);

    const { pid, userDataDir } = browser;
    await browser.close();
    browser = null;

    assert.equal(fs.existsSync(userDataDir), false, "userDataDir must be removed after fallback browser.close()");
    assertProcessGone(pid);
  } finally {
    if (browser) await browser.close();
  }
});
