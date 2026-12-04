import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { URL } from "node:url";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const SYSTEM_CHROME_PATHS = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
];

const PLAYWRIGHT_SUBPATHS = [
  "chrome-linux64/chrome",
  "chrome-linux/chrome",
];

const CSP_LISTENER_SCRIPT = `(() => {
  if (!Array.isArray(window.__cspViolations)) {
    window.__cspViolations = [];
  }
  window.addEventListener("securitypolicyviolation", (event) => {
    window.__cspViolations.push({
      violatedDirective: event.violatedDirective || "",
      effectiveDirective: event.effectiveDirective || "",
      blockedURI: event.blockedURI || "",
      sourceFile: event.sourceFile || "",
      lineNumber: Number(event.lineNumber || 0),
    });
  });
})();`;

function isRegularFile(candidate) {
  if (typeof candidate !== "string") return false;
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  try {
    return fs.statSync(trimmed).isFile();
  } catch {
    return false;
  }
}

function getPlaywrightCacheDirs(env) {
  const dirs = [];
  const seen = new Set();
  const add = (dir) => {
    if (typeof dir !== "string" || !dir.trim()) return;
    const normalized = path.resolve(dir.trim());
    if (seen.has(normalized)) return;
    seen.add(normalized);
    dirs.push(normalized);
  };

  if (env?.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== "0") {
    add(env.PLAYWRIGHT_BROWSERS_PATH);
  }

  const homes = [];
  if (typeof env?.HOME === "string" && env.HOME.trim()) homes.push(env.HOME.trim());
  try {
    homes.push(os.homedir());
  } catch {
    // Ignore unavailable homedir.
  }
  try {
    const info = os.userInfo();
    if (info?.homedir) homes.push(info.homedir);
  } catch {
    // Ignore environments without passwd entry.
  }

  for (const home of homes) {
    add(path.join(home, ".cache", "ms-playwright"));
  }
  return dirs;
}

export function findChromeBinary(env = process.env) {
  const envCandidates = [
    env?.CHROME_BIN,
    env?.CHROMIUM_BIN,
    env?.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  ];
  for (const candidate of envCandidates) {
    if (isRegularFile(candidate)) return candidate.trim();
  }

  for (const candidate of SYSTEM_CHROME_PATHS) {
    if (isRegularFile(candidate)) return candidate;
  }

  for (const cacheDir of getPlaywrightCacheDirs(env)) {
    try {
      const entries = fs.readdirSync(cacheDir).sort().reverse();
      for (const entry of entries) {
        for (const sub of PLAYWRIGHT_SUBPATHS) {
          const candidate = path.join(cacheDir, entry, sub);
          if (isRegularFile(candidate)) return candidate;
        }
      }
    } catch {
      // Playwright cache directory does not exist or is unreadable.
    }
  }

  return null;
}

function parseLoopbackWsUrl(wsUrl) {
  let parsed;
  try {
    parsed = new URL(wsUrl);
  } catch {
    throw new Error(`Invalid CDP WebSocket URL: ${wsUrl}`);
  }
  if (parsed.protocol !== "ws:") {
    throw new Error(`Refusing non-ws CDP WebSocket URL: ${parsed.protocol}`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error(`Refusing non-loopback CDP WebSocket host: ${parsed.hostname}`);
  }
  return parsed;
}

function encodeClientFrame(opcode, payloadBuffer) {
  const payload = Buffer.isBuffer(payloadBuffer)
    ? payloadBuffer
    : Buffer.from(payloadBuffer);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  const mask = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

function connectNativeWebSocket(parsed, timeoutMs) {
  const ws = new globalThis.WebSocket(parsed.href);
  const messageListeners = new Set();
  const closeListeners = new Set();
  let closed = false;
  let settled = false;

  const notifyClose = () => {
    if (closed) return;
    closed = true;
    for (const fn of closeListeners) {
      try {
        fn();
      } catch {
        // Ignore listener errors during teardown.
      }
    }
  };

  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          ws.close();
        } catch {
          // Ignore close errors after timeout.
        }
        reject(new Error(`CDP WebSocket handshake timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    timer.unref?.();

    ws.addEventListener("open", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve();
      }
    });

    ws.addEventListener("error", (event) => {
      const message = event?.message || `CDP WebSocket error for ${parsed.href}`;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(message));
      }
    });

    ws.addEventListener("close", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error("CDP WebSocket closed before handshake completed"));
      }
      notifyClose();
    });

    ws.addEventListener("message", (event) => {
      const text = typeof event.data === "string" ? event.data : String(event.data);
      for (const fn of messageListeners) {
        try {
          fn(text);
        } catch {
          // Listener exceptions should not kill message dispatch.
        }
      }
    });
  });

  return {
    ready,
    isFallback: false,
    send(text) {
      if (closed) throw new Error("CDP WebSocket is closed");
      ws.send(String(text));
    },
    close() {
      if (closed) return;
      try {
        ws.close();
      } catch {
        // Ignore already-closed sockets.
      }
      notifyClose();
    },
    onMessage(fn) {
      messageListeners.add(fn);
      return () => messageListeners.delete(fn);
    },
    onClose(fn) {
      closeListeners.add(fn);
      return () => closeListeners.delete(fn);
    },
  };
}

function connectFallbackWebSocket(parsed, timeoutMs) {
  const host = parsed.hostname === "localhost"
    ? "127.0.0.1"
    : parsed.hostname.replace(/^\[|\]$/g, "");
  const port = Number(parsed.port || 80);
  const reqPath = `${parsed.pathname || "/"}${parsed.search || ""}`;
  const key = crypto.randomBytes(16).toString("base64");
  const expectedAccept = crypto
    .createHash("sha1")
    .update(key + WS_GUID)
    .digest("base64");

  const socket = net.connect({ host, port });
  const messageListeners = new Set();
  const closeListeners = new Set();

  let upgraded = false;
  let closed = false;
  let settled = false;
  let recvBuf = Buffer.alloc(0);
  let fragmentChunks = [];

  const notifyClose = () => {
    if (closed) return;
    closed = true;
    for (const fn of closeListeners) {
      try {
        fn();
      } catch {
        // Ignore listener errors during teardown.
      }
    }
  };

  const deliverMessage = (text) => {
    for (const fn of messageListeners) {
      try {
        fn(text);
      } catch {
        // Listener exceptions should not kill frame decoding.
      }
    }
  };

  const parseFrames = () => {
    while (!closed && recvBuf.length >= 2) {
      const b0 = recvBuf[0];
      const b1 = recvBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (recvBuf.length < 4) return;
        payloadLen = recvBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (recvBuf.length < 10) return;
        const bigLen = recvBuf.readBigUInt64BE(2);
        if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
          socket.destroy(new Error("WebSocket frame length overflow"));
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (recvBuf.length < offset + maskLen + payloadLen) return;

      let payload;
      if (masked) {
        const mask = recvBuf.subarray(offset, offset + 4);
        const raw = recvBuf.subarray(offset + 4, offset + 4 + payloadLen);
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] = raw[i] ^ mask[i & 3];
        }
      } else {
        payload = recvBuf.subarray(offset, offset + payloadLen);
      }

      recvBuf = recvBuf.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        if (!closed && !socket.destroyed) {
          try {
            socket.write(encodeClientFrame(0x8, Buffer.alloc(0)));
          } catch {
            // Ignore write errors while closing.
          }
          socket.end();
        }
        notifyClose();
        return;
      }
      if (opcode === 0x9) {
        if (!closed && !socket.destroyed) {
          try {
            socket.write(encodeClientFrame(0x0a, payload));
          } catch {
            // Ignore pong write failure on closing socket.
          }
        }
        continue;
      }
      if (opcode === 0x0a) {
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          fragmentChunks = [];
          deliverMessage(payload.toString("utf8"));
        } else {
          fragmentChunks = [Buffer.from(payload)];
        }
      } else if (opcode === 0x0) {
        fragmentChunks.push(Buffer.from(payload));
        if (fin) {
          const full = Buffer.concat(fragmentChunks);
          fragmentChunks = [];
          deliverMessage(full.toString("utf8"));
        }
      }
    }
  };

  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error(`CDP WebSocket fallback handshake timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    timer.unref?.();

    const failHandshake = (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(err);
      }
    };

    socket.once("connect", () => {
      const request = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: ${parsed.host}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        "",
        "",
      ].join("\r\n");
      socket.write(request);
    });

    socket.on("data", (chunk) => {
      recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);

      if (!upgraded) {
        const headerEnd = recvBuf.indexOf("\r\n\r\n");
        if (headerEnd === -1) {
          if (recvBuf.length > 16384) {
            failHandshake(new Error("CDP WebSocket handshake header too large"));
          }
          return;
        }
        const rawHeader = recvBuf.subarray(0, headerEnd).toString("latin1");
        recvBuf = recvBuf.subarray(headerEnd + 4);
        const lines = rawHeader.split("\r\n");
        const statusLine = lines[0] || "";
        if (!/^HTTP\/1\.1\s+101\b/i.test(statusLine)) {
          failHandshake(new Error(`CDP WebSocket upgrade failed: ${statusLine}`));
          return;
        }
        const headers = new Map();
        for (let i = 1; i < lines.length; i += 1) {
          const sep = lines[i].indexOf(":");
          if (sep === -1) continue;
          const name = lines[i].slice(0, sep).trim().toLowerCase();
          const val = lines[i].slice(sep + 1).trim();
          headers.set(name, val);
        }
        if ((headers.get("upgrade") || "").toLowerCase() !== "websocket") {
          failHandshake(new Error("CDP WebSocket missing Upgrade: websocket header"));
          return;
        }
        if (headers.get("sec-websocket-accept") !== expectedAccept) {
          failHandshake(new Error("CDP WebSocket Sec-WebSocket-Accept mismatch"));
          return;
        }
        upgraded = true;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      }

      if (upgraded && recvBuf.length > 0) {
        parseFrames();
      }
    });

    socket.on("error", (err) => {
      failHandshake(err);
      notifyClose();
    });

    socket.on("close", () => {
      failHandshake(new Error("CDP WebSocket closed before handshake completed"));
      notifyClose();
    });
  });

  return {
    ready,
    isFallback: true,
    send(text) {
      if (closed || !upgraded || socket.destroyed) {
        throw new Error("CDP WebSocket is not open");
      }
      socket.write(encodeClientFrame(0x1, Buffer.from(String(text), "utf8")));
    },
    close() {
      if (closed) return;
      if (upgraded && !socket.destroyed) {
        try {
          socket.write(encodeClientFrame(0x8, Buffer.alloc(0)));
        } catch {
          // Ignore write errors during shutdown.
        }
      }
      try {
        socket.end();
        socket.destroy();
      } catch {
        // Ignore already-destroyed socket.
      }
      notifyClose();
    },
    onMessage(fn) {
      messageListeners.add(fn);
      return () => messageListeners.delete(fn);
    },
    onClose(fn) {
      closeListeners.add(fn);
      return () => closeListeners.delete(fn);
    },
  };
}

export function connectCdpSocket(wsUrl, { forceFallback = false, timeoutMs = 15000 } = {}) {
  const parsed = parseLoopbackWsUrl(wsUrl);
  if (!forceFallback && typeof globalThis.WebSocket === "function") {
    return connectNativeWebSocket(parsed, timeoutMs);
  }
  return connectFallbackWebSocket(parsed, timeoutMs);
}

async function fetchJson(url, { method = "GET", timeoutMs = 10000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(url, { method, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} for ${method} ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function terminateChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(killTimer);
      clearTimeout(hardTimer);
      resolve();
    };

    child.once("exit", finish);
    child.once("close", finish);

    try {
      child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }

    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process may have already exited.
        }
      }
    }, 2000);
    killTimer.unref?.();

    const hardTimer = setTimeout(finish, 5000);
    hardTimer.unref?.();
  });
}

async function removeTempDir(dirPath) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await fsp.rm(dirPath, { recursive: true, force: true });
      return;
    } catch {
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
}

function formatConsoleArgs(args) {
  if (!Array.isArray(args)) return "";
  return args
    .map((arg) => {
      if (arg?.value !== undefined) return String(arg.value);
      if (arg?.description !== undefined) return String(arg.description);
      return String(arg?.type || "");
    })
    .join(" ");
}

function createPageHandle({ ws, targetId, timeoutMs, onClosed }) {
  let nextId = 1;
  let closed = false;
  const pending = new Map();
  const loadWaiters = new Set();
  const requests = [];
  const consoleErrors = [];
  const pageErrors = [];
  const cspConsoleViolations = [];

  const rejectPending = (err) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      pending.delete(id);
    }
    for (const waiter of loadWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
      loadWaiters.delete(waiter);
    }
  };

  ws.onClose(() => {
    closed = true;
    rejectPending(new Error("CDP page WebSocket closed"));
    onClosed(targetId);
  });

  ws.onMessage((raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (typeof msg.id === "number") {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(`CDP ${entry.method} failed: ${msg.error.message || JSON.stringify(msg.error)}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    const { method, params = {} } = msg;
    if (method === "Page.loadEventFired") {
      for (const waiter of Array.from(loadWaiters)) {
        clearTimeout(waiter.timer);
        loadWaiters.delete(waiter);
        waiter.resolve();
      }
      return;
    }

    if (method === "Network.requestWillBeSent") {
      requests.push({
        url: params.request?.url || "",
        method: params.request?.method || "GET",
        resourceType: params.type || "",
        timestamp: params.timestamp ?? Date.now(),
      });
      return;
    }

    if (method === "Runtime.exceptionThrown") {
      const details = params.exceptionDetails || {};
      const text = details.exception?.description || details.text || "Uncaught exception";
      pageErrors.push({
        text,
        url: details.url || "",
        lineNumber: Number(details.lineNumber || 0),
        columnNumber: Number(details.columnNumber || 0),
      });
      return;
    }

    if (method === "Runtime.consoleAPICalled") {
      const text = formatConsoleArgs(params.args);
      if (params.type === "error") {
        consoleErrors.push({ type: params.type, text });
      }
      if (/content security policy/i.test(text)) {
        cspConsoleViolations.push({
          source: "console",
          text,
        });
      }
    }
  });

  const send = (method, params = {}, cmdTimeoutMs = timeoutMs) => {
    if (closed) {
      return Promise.reject(new Error(`CDP page is closed (cannot send ${method})`));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP command ${method} timed out after ${cmdTimeoutMs}ms`));
      }, cmdTimeoutMs);
      timer.unref?.();
      pending.set(id, { method, resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  };

  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {
      expression: String(expression),
      awaitPromise: true,
      returnByValue: true,
    });
    if (result?.exceptionDetails) {
      const details = result.exceptionDetails;
      const msg = details.exception?.description || details.text || "Evaluation threw an exception";
      throw new Error(`CDP evaluate failed: ${msg}`);
    }
    return result?.result?.value;
  };

  const waitFor = async (expression, waitTimeoutMs = 10000, intervalMs = 50) => {
    const deadline = Date.now() + waitTimeoutMs;
    let lastError = null;
    while (Date.now() <= deadline) {
      try {
        const value = await evaluate(expression);
        if (value) return value;
        lastError = null;
      } catch (err) {
        lastError = err;
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    const suffix = lastError ? ` (last error: ${lastError.message})` : "";
    throw new Error(`waitFor timed out after ${waitTimeoutMs}ms for expression: ${expression}${suffix}`);
  };

  const goto = async (url, { waitUntilLoad = true, timeoutMs: navTimeoutMs = timeoutMs } = {}) => {
    let loadPromise = null;
    let waiter = null;
    if (waitUntilLoad) {
      loadPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          loadWaiters.delete(waiter);
          reject(new Error(`Page load timed out after ${navTimeoutMs}ms for ${url}`));
        }, navTimeoutMs);
        timer.unref?.();
        waiter = { resolve, reject, timer };
        loadWaiters.add(waiter);
      });
    }

    let nav;
    try {
      nav = await send("Page.navigate", { url }, navTimeoutMs);
    } catch (err) {
      if (waiter) {
        clearTimeout(waiter.timer);
        loadWaiters.delete(waiter);
      }
      throw err;
    }

    if (nav?.errorText) {
      if (waiter) {
        clearTimeout(waiter.timer);
        loadWaiters.delete(waiter);
      }
      throw new Error(`Navigation to ${url} failed: ${nav.errorText}`);
    }

    if (loadPromise) {
      await loadPromise;
    }
    return nav;
  };

  const click = async (selector, { timeoutMs: waitTimeoutMs = 10000 } = {}) => {
    const sel = JSON.stringify(selector);
    await waitFor(`Boolean(document.querySelector(${sel}))`, waitTimeoutMs);
    await evaluate(`(() => {
      const el = document.querySelector(${sel});
      if (!el) throw new Error("Element not found: " + ${sel});
      if (typeof el.focus === "function") el.focus();
      el.click();
      return true;
    })()`);
  };

  const fill = async (selector, value, { timeoutMs: waitTimeoutMs = 10000 } = {}) => {
    const sel = JSON.stringify(selector);
    const val = JSON.stringify(String(value));
    await waitFor(`Boolean(document.querySelector(${sel}))`, waitTimeoutMs);
    await evaluate(`(() => {
      const el = document.querySelector(${sel});
      if (!el) throw new Error("Element not found: " + ${sel});
      if (typeof el.focus === "function") el.focus();
      el.value = ${val};
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
  };

  const getCspViolations = async () => {
    let domViolations = [];
    try {
      const res = await evaluate("Array.isArray(window.__cspViolations) ? window.__cspViolations.slice() : []");
      if (Array.isArray(res)) domViolations = res;
    } catch {
      domViolations = [];
    }
    return [...domViolations, ...cspConsoleViolations];
  };

  const close = () => {
    if (closed) return;
    closed = true;
    ws.close();
    onClosed(targetId);
  };

  return {
    send,
    goto,
    evaluate,
    waitFor,
    click,
    fill,
    getRequests: () => requests.slice(),
    clearRequests: () => {
      requests.length = 0;
    },
    getConsoleErrors: () => consoleErrors.slice(),
    getPageErrors: () => pageErrors.slice(),
    getCspViolations,
    close,
    get usingFallbackWebSocket() {
      return ws.isFallback;
    },
  };
}

export async function launchBrowser({
  chromeBin = findChromeBinary(),
  timeoutMs = 45000,
  forceWebSocketFallback = false,
} = {}) {
  if (!chromeBin) {
    const err = new Error("No Chromium/Chrome binary found");
    err.code = "CHROME_NOT_FOUND";
    throw err;
  }
  if (!isRegularFile(chromeBin)) {
    const err = new Error(`Chrome binary is not an existing file: ${chromeBin}`);
    err.code = "CHROME_NOT_FOUND";
    throw err;
  }

  const userDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "agentlb-cdp-"));
  await fsp.chmod(userDataDir, 0o700);

  const args = [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-background-networking",
    "--disable-extensions",
    "--disable-sync",
    "--mute-audio",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ];

  const child = spawn(chromeBin, args, {
    stdio: ["ignore", "ignore", "pipe"],
  });

  let devToolsPort;
  let stderrTail = "";
  try {
    devToolsPort = await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`Timed out waiting for Chromium DevTools after ${timeoutMs}ms. stderr: ${stderrTail}`));
        }
      }, timeoutMs);
      timer.unref?.();

      const onData = (chunk) => {
        const text = chunk.toString("utf8");
        stderrTail = (stderrTail + text).slice(-32768);
        const match = stderrTail.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/[^\s]+)/);
        if (match && !settled) {
          settled = true;
          clearTimeout(timer);
          child.stderr.off("data", onData);
          resolve(Number(match[2]));
        }
      };

      child.stderr.on("data", onData);
      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
      child.once("exit", (code, signal) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Chromium exited before DevTools became ready (code=${code}, signal=${signal}). stderr: ${stderrTail}`));
        }
      });
    });
  } catch (err) {
    await terminateChild(child);
    await removeTempDir(userDataDir);
    throw err;
  }

  const openPages = new Set();
  const usedTargetIds = new Set();
  let closePromise = null;

  const pickOrCreatePageTarget = async () => {
    const listUrl = `http://127.0.0.1:${devToolsPort}/json/list`;
    const targets = await fetchJson(listUrl, { timeoutMs });
    if (Array.isArray(targets)) {
      const existing = targets.find(
        (t) => t?.type === "page" && typeof t.webSocketDebuggerUrl === "string" && !usedTargetIds.has(t.id),
      );
      if (existing) return existing;
    }

    const newUrl = `http://127.0.0.1:${devToolsPort}/json/new?about:blank`;
    try {
      return await fetchJson(newUrl, { method: "PUT", timeoutMs });
    } catch {
      return await fetchJson(newUrl, { method: "GET", timeoutMs });
    }
  };

  const openPage = async () => {
    if (closePromise) {
      throw new Error("Browser is already closed");
    }
    const target = await pickOrCreatePageTarget();
    if (!target || typeof target.webSocketDebuggerUrl !== "string") {
      throw new Error("Failed to acquire a Chromium page target");
    }
    usedTargetIds.add(target.id);

    const ws = connectCdpSocket(target.webSocketDebuggerUrl, {
      forceFallback: forceWebSocketFallback,
      timeoutMs,
    });
    const page = createPageHandle({
      ws,
      targetId: target.id,
      timeoutMs,
      onClosed(id) {
        usedTargetIds.delete(id);
        openPages.delete(page);
      },
    });
    openPages.add(page);

    try {
      await ws.ready;
      await page.send("Page.enable");
      await page.send("Runtime.enable");
      await page.send("Network.enable");
      await page.send("Page.addScriptToEvaluateOnNewDocument", {
        source: CSP_LISTENER_SCRIPT,
      });
    } catch (err) {
      page.close();
      throw err;
    }

    return page;
  };

  const close = () => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      for (const page of Array.from(openPages)) {
        try {
          page.close();
        } catch {
          // Ignore page close errors during browser teardown.
        }
      }
      openPages.clear();
      await terminateChild(child);
      await removeTempDir(userDataDir);
    })();
    return closePromise;
  };

  return {
    pid: child.pid,
    port: devToolsPort,
    userDataDir,
    openPage,
    close,
  };
}
