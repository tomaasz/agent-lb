#!/usr/bin/env node
/**
 * setup.js — uniwersalny skrypt konfiguracji klienta Claude i Codex dla Windows, Debian, Ubuntu i macOS.
 *
 * Konfiguruje:
 *  1. Claude Code CLI (~/.claude/settings.json -> sekcja env)
 *  2. Oficjalne rozszerzenie Claude Code w VS Code (settings.json -> claudeCode.environmentVariables)
 *  3. Zmienne środowiskowe systemowe (Rejestr Windows User / ~/.config/agent-lb.env + .bashrc/.zshrc na Linux)
 *  4. Bezpiecznie usuwa/backupuje starą sesję OAuth (~/.claude/.credentials.json), zapobiegając błędowi "Auth conflict".
 *
 * Użycie:
 *   node setup.js
 *   node setup.js --url https://your-server.com
 *   node setup.js --key tc-...
 *   node setup.js --test
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const https = require("https");
const readline = require("readline");
const { execFileSync } = require("child_process");

// __AGENTLB_COMMON_JS_BEGIN__
const _agentlbCommon = require("./lib/common.js");
// __AGENTLB_COMMON_JS_END__

const isWin = process.platform === "win32";
const isMac = process.platform === "darwin";
const isWsl = _agentlbCommon.detectWsl();

// Domyślne wartości
let targetUrl = _agentlbCommon.normalizeServerUrl(
  process.env.AGENT_LB_URL ||
    process.env.AGENTLB_URL ||
    process.env.CLAUDE_LB_URL ||
    "http://localhost:3456",
);
let apiKey =
  process.env.AGENT_LB_API_KEY ||
  process.env.AGENTLB_API_KEY ||
  process.env.CLAUDE_LB_API_KEY ||
  process.env.CODEX_LB_API_KEY ||
  keyFromCustomHeaders(process.env.ANTHROPIC_CUSTOM_HEADERS) ||
  process.env.ANTHROPIC_API_KEY ||
  "";
let runTest = false;
let skipVscode = false;
let skipEnv = false;
let setupCodex = true;
let skipInstall = false;
let uninstall = false;
let withAgy = false;
let withAgylb = false;
let lang = (
  process.env.AGENT_LB_LANG ||
  process.env.LC_ALL ||
  process.env.LANG ||
  ""
)
  .toLowerCase()
  .startsWith("pl")
  ? "pl"
  : "en";

// Parsowanie argumentów
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--url" && args[i + 1]) {
    targetUrl = _agentlbCommon.normalizeServerUrl(args[++i]);
  } else if (arg === "--key" && args[i + 1]) {
    apiKey = args[++i].trim();
  } else if (arg === "--lang" && args[i + 1]) {
    lang = args[++i].toLowerCase() === "pl" ? "pl" : "en";
  } else if (arg === "--test") {
    runTest = true;
  } else if (arg === "--codex") {
    setupCodex = true;
  } else if (arg === "--skip-codex") {
    setupCodex = false;
  } else if (arg === "--skip-install" || arg === "--no-install") {
    skipInstall = true;
  } else if (arg === "--skip-vscode") {
    skipVscode = true;
  } else if (arg === "--skip-env") {
    skipEnv = true;
  } else if (arg === "--uninstall") {
    uninstall = true;
  } else if (arg === "--with-agy" || arg === "--agy") {
    withAgy = true;
  } else if (arg === "--with-agylb") {
    withAgylb = true;
  } else if (arg === "-h" || arg === "--help") {
    if (lang === "pl") {
      console.log(`
Agent-LB Client Setup (Uniwersalny: Windows / Linux / macOS)

Użycie:
  node setup.js [opcje]

Opcje:
  --url URL        Adres serwera proxy (domyślnie: ${targetUrl})
  --key KLUCZ      Klucz API proxy (tc-...)
  --lang pl|en     Wybór języka (domyślnie: ${lang})
  --codex          Skonfiguruj również klienta OpenAI Codex CLI
  --test           Wykonaj próbne uruchomienie po konfiguracji
  --no-install     Pomiń automatyczną instalację pakietów npm
  --skip-vscode    Pomiń konfigurację rozszerzeń VS Code
  --skip-env       Pomiń konfigurację zmiennych powłoki / systemu
  --with-agy       Zainstaluj też agybridge (AGY lokalnie: Hermes, OpenCode, OpenClaw, Claude MCP)
  --with-agylb     Skonfiguruj interaktywne AGY ze wspólną pulą kont (wymaga agy i Python 3.8+)
  --uninstall      Usuń ustawienia Agent-LB z profilu klienta
  -h, --help       Pokaż ten ekran pomocy
`);
    } else {
      console.log(`
Agent-LB Client Setup (Universal: Windows / Linux / macOS)

Usage:
  node setup.js [options]

Options:
  --url URL        Proxy server URL (default: ${targetUrl})
  --key KEY        Proxy client API key (tc-...)
  --lang pl|en     Language selection (default: ${lang})
  --codex          Also configure OpenAI Codex CLI
  --test           Run connectivity and authentication test after setup
  --no-install     Skip automatic npm package installation
  --skip-vscode    Skip configuration of VS Code extensions
  --skip-env       Skip shell / registry environment variables
  --with-agy       Also install agybridge (local AGY: Hermes, OpenCode, OpenClaw, Claude MCP)
  --with-agylb     Set up interactive AGY with the shared account pool (requires agy and Python 3.8+)
  --uninstall      Remove Agent-LB configurations and restore backups
      `);
    }
    process.exit(0);
  }
}

function promptHidden(query) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY || !process.stdin.setRawMode) {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      rl.question(query, (ans) => {
        rl.close();
        resolve(ans.trim());
      });
      return;
    }
    process.stdout.write(query);
    let input = "";
    const oldRaw = process.stdin.isRaw;
    const finish = (value) => {
      process.stdin.setRawMode?.(Boolean(oldRaw));
      process.stdin.pause();
      process.stdin.removeListener("data", onData);
      process.stdout.write("\n");
      resolve(value.trim());
    };
    const onData = (chunk) => {
      for (const char of String(chunk)) {
        if (char === "\n" || char === "\r" || char === "\u0004")
          return finish(input);
        if (char === "\u0003") {
          process.exit(130);
          return;
        }
        if (char === "\u0008" || char === "\x7f") input = input.slice(0, -1);
        else input += char;
      }
    };
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", onData);
  });
}

function checkUrlOnce(urlPath, urlStr, key) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlPath, urlStr);
    } catch (_e) {
      return reject(new Error(`Niepoprawny format URL: ${urlStr}`));
    }

    const isHttps = parsed.protocol === "https:";
    const client = isHttps ? https : http;

    const req = client.request(
      parsed,
      {
        method: "GET",
        headers: {
          "x-api-key": key,
          "User-Agent": "agentlb-setup/2.1",
        },
        timeout: 15000,
      },
      (res) => {
        if (res.statusCode === 200) {
          resolve(200);
        } else if (res.statusCode === 401 || res.statusCode === 403) {
          reject(
            new Error(
              `Serwer odrzucił klucz API (kod HTTP ${res.statusCode}). Sprawdź poprawność klucza proxy.`,
            ),
          );
        } else {
          resolve(res.statusCode);
        }
      },
    );

    req.on("timeout", () => {
      req.destroy();
      reject(
        new Error(
          `Przekroczono limit czasu połączenia z ${urlStr}. Sprawdź, czy serwer działa i maszyna ma połączenie z siecią.`,
        ),
      );
    });

    req.on("error", (err) => {
      reject(
        new Error(
          `Błąd połączenia z ${urlStr} (${err.message}). Upewnij się, że masz połączenie z adresem serwera.`,
        ),
      );
    });

    req.end();
  });
}

async function checkConnection(urlStr, key) {
  let code = await checkUrlOnce("/v1/models", urlStr, key);
  if (code === 401 || code === 403) {
    throw new Error(
      `Serwer odrzucił klucz (kod ${code}). Upewnij się, że podajesz prawidłowy klucz stacji roboczej.`,
    );
  }
  if (code === 404) {
    code = await checkUrlOnce("/backend-api/codex/models", urlStr, key);
    if (code === 401 || code === 403) {
      throw new Error(`Serwer odrzucił klucz (kod ${code}).`);
    }
  }
  if (code === 404) {
    code = await checkUrlOnce("/agent-lb/status", urlStr, key);
  }
  return code === 200 || code < 500;
}

function stripJsonComments(str) {
  // VS Code settings are JSONC.  Regexes remove the `//` in a URL or a
  // credential value as if it were a comment, which silently discards user
  // settings.  Scan strings and comments separately, then remove trailing
  // commas in a second string-aware pass.
  let out = "";
  let inString = false;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    const n = str[i + 1];
    if (lineComment) {
      if (c === "\n" || c === "\r") {
        lineComment = false;
        out += c;
      }
      continue;
    }
    if (blockComment) {
      if (c === "*" && n === "/") {
        blockComment = false;
        i++;
      } else if (c === "\n" || c === "\r") out += c;
      continue;
    }
    if (inString) {
      out += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === "/" && n === "/") {
      lineComment = true;
      i++;
      continue;
    }
    if (c === "/" && n === "*") {
      blockComment = true;
      i++;
      continue;
    }
    out += c;
  }
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i++) {
    const c = out[i];
    if (inString) {
      cleaned += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      cleaned += c;
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (/\s/.test(out[j] || "")) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    cleaned += c;
  }
  return cleaned;
}

// One backup per file, taken the first time this installer touches it, so it
// holds the user's original (pre-AgentLB) content.  Re-runs used to add a new
// timestamped copy — with the API key inside — on every invocation.
function backupPath(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const backup = `${filePath}.bak-agent-lb`;
  if (fs.existsSync(backup)) return backup;
  try {
    fs.copyFileSync(filePath, backup, fs.constants.COPYFILE_EXCL);
    // The source may predate this installer and be world-readable.  Backups
    // contain the API key after the write, so never inherit that loose mode.
    fs.chmodSync(backup, 0o600);
    return backup;
  } catch (err) {
    console.warn(
      `[Ostrzeżenie] Nie udało się utworzyć kopii ${filePath}: ${err.message}`,
    );
    return null;
  }
}

let atomicSeq = 0;

function writeTextAtomic(filePath, content, mode = 0o600) {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${atomicSeq++}`;
  fs.writeFileSync(tmp, content, { mode });
  try {
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

function writeJsonSafe(filePath, value, mode = 0o600) {
  const content = JSON.stringify(value, null, 2) + "\n";
  try {
    if (fs.readFileSync(filePath, "utf8") === content) return;
  } catch {}
  backupPath(filePath);
  writeTextAtomic(filePath, content, mode);
}

function withFileTransaction(fn) {
  const txDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentlb-tx-"));
  try {
    fs.chmodSync(txDir, 0o700);
  } catch {}
  const recorded = new Map();
  const createdBackups = [];
  let seq = 0;

  const tx = {
    snapshot(filePath) {
      const key = path.resolve(filePath);
      if (recorded.has(key)) return;
      const existed = fs.existsSync(filePath);
      let snapshotPath = null;
      let mode = 0o600;
      let isDir = false;
      if (existed) {
        const st = fs.lstatSync(filePath);
        if (st.isDirectory()) {
          isDir = true;
        } else if (st.isFile()) {
          mode = st.mode & 0o777;
          snapshotPath = path.join(txDir, `${seq++}.snap`);
          fs.copyFileSync(filePath, snapshotPath);
          try {
            fs.chmodSync(snapshotPath, 0o600);
          } catch {}
        }
      }
      recorded.set(key, { filePath, existed, isDir, mode, snapshotPath });
    },
    writeText(filePath, content, mode = 0o600, { backup = false } = {}) {
      tx.snapshot(filePath);
      if (backup) {
        const expectedBackup = `${filePath}.bak-agent-lb`;
        const hadBackup = fs.existsSync(expectedBackup);
        const created = backupPath(filePath);
        if (created && !hadBackup) createdBackups.push(created);
      }
      writeTextAtomic(filePath, content, mode);
    },
    writeJson(filePath, value, mode = 0o600) {
      const content = JSON.stringify(value, null, 2) + "\n";
      if (fs.existsSync(filePath) && fs.lstatSync(filePath).isDirectory()) {
        const err = new Error(
          `EISDIR: illegal operation on a directory, open '${filePath}'`,
        );
        err.code = "EISDIR";
        throw err;
      }
      try {
        if (fs.readFileSync(filePath, "utf8") === content) return;
      } catch {}
      tx.writeText(filePath, content, mode, { backup: true });
    },
  };

  try {
    return fn(tx);
  } catch (err) {
    if (recorded.size > 0) {
      console.warn(
        `[Rollback] Przywracanie ${recorded.size} plik(ów) po błędzie: ${err.message}`,
      );
    }
    for (const entry of [...recorded.values()].reverse()) {
      try {
        if (entry.isDir) continue;
        if (
          entry.existed &&
          entry.snapshotPath &&
          fs.existsSync(entry.snapshotPath)
        ) {
          writeTextAtomic(
            entry.filePath,
            fs.readFileSync(entry.snapshotPath),
            entry.mode,
          );
        } else if (!entry.existed && fs.existsSync(entry.filePath)) {
          const st = fs.lstatSync(entry.filePath);
          if (st.isFile()) fs.unlinkSync(entry.filePath);
        }
      } catch {}
    }
    for (const bPath of createdBackups.reverse()) {
      try {
        if (fs.existsSync(bPath) && fs.lstatSync(bPath).isFile()) {
          fs.unlinkSync(bPath);
        }
      } catch {}
    }
    throw err;
  } finally {
    try {
      fs.rmSync(txDir, { recursive: true, force: true });
    } catch {}
  }
}

// Every place the installer may write Claude Code extension settings:
// VS Code and VS Code-family IDEs (Cursor, Windsurf, VSCodium, Insiders, Antigravity)
// plus Remote-SSH / WSL server directories.
const IDE_APPS = [
  { dir: "Code", label: "VS Code" },
  { dir: "Code - Insiders", label: "VS Code Insiders" },
  { dir: "Cursor", label: "Cursor" },
  { dir: "Windsurf", label: "Windsurf" },
  { dir: "VSCodium", label: "VSCodium" },
  { dir: "Antigravity", label: "Antigravity IDE" },
];

function vscodeSettingsTargets() {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const targets = [];
  for (const app of IDE_APPS) {
    const dir = isWin
      ? path.join(appData, app.dir, "User")
      : isMac
        ? path.join(home, "Library", "Application Support", app.dir, "User")
        : path.join(home, ".config", app.dir, "User");
    targets.push({ dir, label: app.label, isServer: false });
  }
  for (const [serverBase, label] of [
    [".vscode-server", "VS Code Server"],
    [".vscode-server-insiders", "VS Code Insiders Server"],
    [".cursor-server", "Cursor Server"],
    [".windsurf-server", "Windsurf Server"],
    [".antigravity-server", "Antigravity Server"],
  ]) {
    targets.push({ dir: path.join(home, serverBase, "data", "Machine"), label, isServer: true });
    targets.push({ dir: path.join(home, serverBase, "data", "User"), label, isServer: true });
  }
  return targets;
}

function vscodeSettingsDirs() {
  return vscodeSettingsTargets().map((t) => t.dir);
}

const OPENCODE_BASE_MODELS = {
  "claude-fable-5-1": { name: "Claude Fable 5.1" },
  "claude-fable-5": { name: "Claude Fable 5" },
  "claude-opus-5-5": { name: "Claude Opus 5.5" },
  "claude-opus-5": { name: "Claude Opus 5" },
  "claude-opus-4-8": { name: "Claude Opus 4.8" },
  "claude-opus-4-7": { name: "Claude Opus 4.7" },
  "claude-opus-4-6": { name: "Claude Opus 4.6" },
  "claude-sonnet-5-5": { name: "Claude Sonnet 5.5" },
  "claude-sonnet-5": { name: "Claude Sonnet 5" },
  "claude-sonnet-4-6": { name: "Claude Sonnet 4.6" },
  "claude-haiku-5-5": { name: "Claude Haiku 5.5" },
  "claude-haiku-4-5-20251001": { name: "Claude Haiku 4.5" },
  "codex": { name: "OpenAI Codex (GPT-5.6 Sol)" },
  "gpt-5.6-sol": { name: "GPT-5.6 Sol" },
  "gpt-6-astra": { name: "GPT-6 Astra" },
  "gpt-6-sol": { name: "GPT-6 Sol" },
  "gpt-6-luna": { name: "GPT-6 Luna" },
  "gpt-5.6-terra": { name: "GPT-5.6 Terra" },
  "gpt-5.6-luna": { name: "GPT-5.6 Luna" },
  "gpt-5.3-codex": { name: "GPT-5.3-Codex" },
  "gpt-5.2-codex": { name: "GPT-5.2-Codex" },
  "gpt-5.5": { name: "GPT-5.5" },
  "gpt-4.1": { name: "GPT-4.1" },
  "gpt-4o": { name: "GPT-4o" },
};

function fetchRemoteModels(urlStr, key) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL("/v1/models", urlStr);
    } catch {
      return resolve([]);
    }
    const client = parsed.protocol === "https:" ? https : http;
    const req = client.request(
      parsed,
      {
        method: "GET",
        headers: {
          "x-api-key": key,
          Authorization: `Bearer ${key}`,
          "User-Agent": "agentlb-setup/2.1",
        },
        timeout: 8000,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return resolve([]);
        }
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size <= 1048576) chunks.push(chunk);
        });
        res.on("end", () => {
          if (size > 1048576) return resolve([]);
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (!Array.isArray(data?.data)) return resolve([]);
            resolve(
              data.data
                .filter((m) => m && typeof m.id === "string" && /^[A-Za-z0-9._:/-]{1,100}$/.test(m.id))
                .slice(0, 150)
                .map((m) => ({ id: m.id, name: typeof m.name === "string" && m.name ? m.name : m.id })),
            );
          } catch {
            resolve([]);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve([]);
    });
    req.on("error", () => resolve([]));
    req.end();
  });
}

function stripAiderManagedBlocks(text) {
  const out = [];
  let skip = false;
  for (const line of String(text || "").split(/\r?\n/)) {
    if (/^# >>> agentlb/.test(line)) {
      skip = true;
      continue;
    }
    if (/^# <<< agentlb/.test(line)) {
      skip = false;
      continue;
    }
    if (!skip) out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

function configureOpenCode(urlStr, key, remoteModels) {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const configDir = path.join(home, ".config", "opencode");
  const appDataDir = path.join(appData, "opencode");
  if (!hasCommand("opencode") && !fs.existsSync(configDir) && !(isWin && fs.existsSync(appDataDir))) {
    return false;
  }
  const configPath = path.join(configDir, "opencode.json");
  const authPath = path.join(home, ".local", "share", "opencode", "auth.json");
  try {
    const cfg = fs.existsSync(configPath) ? JSON.parse(stripJsonComments(fs.readFileSync(configPath, "utf8"))) : {};
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new Error("opencode.json nie jest obiektem JSON");

    const models = { ...OPENCODE_BASE_MODELS };
    for (const m of remoteModels || []) {
      if (!Object.hasOwn(models, m.id)) models[m.id] = { name: m.name };
    }
    cfg.provider = cfg.provider || {};
    cfg.provider.agentlb = {
      npm: "@ai-sdk/openai-compatible",
      name: "AgentLB (All Models)",
      options: { baseURL: `${urlStr}/v1`, apiKey: key },
      models,
    };
    cfg.providers = cfg.providers || {};
    cfg.providers.agentlb = {
      npm: "@ai-sdk/openai-compatible",
      name: "AgentLB (All Models)",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: `${urlStr}/v1` },
      options: { baseURL: `${urlStr}/v1`, apiKey: key },
      apiKey: key,
      models,
    };

    withFileTransaction((tx) => {
      fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
      tx.writeJson(configPath, cfg, 0o600);

      fs.mkdirSync(path.dirname(authPath), { recursive: true, mode: 0o700 });
      const auth = fs.existsSync(authPath)
        ? JSON.parse(stripJsonComments(fs.readFileSync(authPath, "utf8")))
        : {};
      if (!auth || typeof auth !== "object" || Array.isArray(auth)) {
        throw new Error("auth.json nie jest obiektem JSON");
      }
      auth.agentlb = { type: "api", key };
      tx.writeJson(authPath, auth, 0o600);

      if (isWin && fs.existsSync(appDataDir)) {
        const winAuthPath = path.join(appDataDir, "auth.json");
        const winAuth = fs.existsSync(winAuthPath) ? safeReadJson(winAuthPath) || {} : {};
        winAuth.agentlb = { type: "api", key };
        tx.writeJson(winAuthPath, winAuth, 0o600);
      }
    });
    console.log(`[OK] Skonfigurowano OpenCode (${configPath}).`);
    return true;
  } catch (err) {
    console.warn(`[Ostrzeżenie] Nie udało się skonfigurować OpenCode: ${err.message}`);
    return false;
  }
}

function configureAider(urlStr, key) {
  const home = os.homedir();
  const aiderConf = path.join(home, ".aider.conf.yml");
  if (!hasCommand("aider") && !fs.existsSync(aiderConf) && !fs.existsSync(path.join(home, ".aider"))) {
    return false;
  }
  try {
    const existing = fs.existsSync(aiderConf) ? fs.readFileSync(aiderConf, "utf8") : "";
    const rest = stripAiderManagedBlocks(existing).trim();
    const hasModel = /^\s*model\s*:/m.test(rest);
    const yamlQuote = (v) => JSON.stringify(String(v));
    let block = "# >>> agentlb >>> (zarzadzane przez setup AgentLB)\n";
    block += `openai-api-base: ${yamlQuote(`${urlStr}/v1`)}\n`;
    block += `openai-api-key: ${yamlQuote(key)}\n`;
    if (!hasModel) block += `model: ${yamlQuote(`openai/${CODEX_MODEL}`)}\n`;
    block += "# <<< agentlb <<<\n";
    const next = (rest ? `${rest}\n\n` : "") + block;
    if (next !== existing) {
      backupPath(aiderConf);
      writeTextAtomic(aiderConf, next, 0o600);
    }
    console.log(`[OK] Skonfigurowano Aider (${aiderConf}).`);
    return true;
  } catch (err) {
    console.warn(`[Ostrzeżenie] Nie udało się skonfigurować Aider: ${err.message}`);
    return false;
  }
}

function configureT3Code(urlStr, key) {
  const home = os.homedir();
  const t3Home = (process.env.T3CODE_HOME || "").trim().replace(/[\\/]+$/, "") || path.join(home, ".t3");
  if (!hasCommand("t3") && !fs.existsSync(t3Home)) return false;
  const userdata = path.join(t3Home, "userdata");
  const cfgPath = path.join(userdata, "settings.json");
  try {
    let settings = {};
    if (fs.existsSync(cfgPath)) {
      const raw = fs.readFileSync(cfgPath, "utf8").trim();
      if (raw) {
        const parsed = JSON.parse(stripJsonComments(raw));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("settings.json nie jest obiektem JSON");
        }
        settings = parsed;
      }
    }
    const isOAuth = fs.existsSync(path.join(home, ".claude", ".credentials.json"));
    const upsertEnv = (existing, updates, removals = []) => {
      const removeSet = new Set(removals);
      const byName = new Map();
      const order = [];
      if (Array.isArray(existing)) {
        for (const item of existing) {
          if (!item || typeof item !== "object" || typeof item.name !== "string") continue;
          if (removeSet.has(item.name)) continue;
          if (!byName.has(item.name)) order.push(item.name);
          byName.set(item.name, item);
        }
      }
      for (const upd of updates) {
        if (!byName.has(upd.name)) order.push(upd.name);
        byName.set(upd.name, { name: upd.name, value: upd.value, sensitive: Boolean(upd.sensitive) });
      }
      return order.map((n) => byName.get(n));
    };
    const mergeHeaders = (existingEnv, includeKey) => {
      const entry = Array.isArray(existingEnv)
        ? existingEnv.find((e) => e && e.name === "ANTHROPIC_CUSTOM_HEADERS" && typeof e.value === "string" && !e.valueRedacted)
        : null;
      const lines = String(entry ? entry.value : "")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.toLowerCase().startsWith("x-api-key:"));
      if (includeKey) lines.push(`x-api-key: ${key}`);
      return lines.join("\n");
    };

    settings.providerInstances =
      settings.providerInstances && typeof settings.providerInstances === "object" && !Array.isArray(settings.providerInstances)
        ? settings.providerInstances
        : {};
    const prevClaude =
      settings.providerInstances.claudeAgent && typeof settings.providerInstances.claudeAgent === "object"
        ? settings.providerInstances.claudeAgent
        : {};
    const cUpdates = [{ name: "ANTHROPIC_BASE_URL", value: urlStr, sensitive: false }];
    const cRemovals = [];
    if (isOAuth) {
      cRemovals.push("ANTHROPIC_API_KEY");
      cUpdates.push({ name: "ANTHROPIC_CUSTOM_HEADERS", value: mergeHeaders(prevClaude.environment, true), sensitive: true });
    } else {
      cUpdates.push({ name: "ANTHROPIC_API_KEY", value: key, sensitive: true });
      const remHdr = mergeHeaders(prevClaude.environment, false);
      if (remHdr) cUpdates.push({ name: "ANTHROPIC_CUSTOM_HEADERS", value: remHdr, sensitive: false });
      else cRemovals.push("ANTHROPIC_CUSTOM_HEADERS");
    }
    settings.providerInstances.claudeAgent = {
      ...prevClaude,
      driver: "claudeAgent",
      enabled: true,
      environment: upsertEnv(prevClaude.environment, cUpdates, cRemovals),
    };

    const prevCodex =
      settings.providerInstances.codex && typeof settings.providerInstances.codex === "object"
        ? settings.providerInstances.codex
        : {};
    settings.providerInstances.codex = {
      ...prevCodex,
      driver: "codex",
      enabled: true,
      environment: upsertEnv(prevCodex.environment, [
        { name: "CODEX_BASE_URL", value: `${urlStr}/backend-api/codex`, sensitive: false },
        { name: "OPENAI_BASE_URL", value: `${urlStr}/v1`, sensitive: false },
        { name: "OPENAI_API_KEY", value: key, sensitive: true },
        { name: "CODEX_LB_API_KEY", value: key, sensitive: true },
      ]),
    };

    const agylbBase = (process.env.AGYLB_HOME || "").trim().replace(/[\\/]+$/, "") || path.join(home, ".local", "share", "agylb");
    const agylbT3Candidates = process.platform === "win32"
      ? [path.join(agylbBase, "t3", "agy.exe"), path.join(agylbBase, "t3", "agy.cmd")]
      : [path.join(agylbBase, "t3", "agy")];
    const agylbT3Shim = agylbT3Candidates.find((p) => fs.existsSync(p));
    if (agylbT3Shim) {
      const prevAgy =
        settings.providerInstances.antigravity && typeof settings.providerInstances.antigravity === "object" && !Array.isArray(settings.providerInstances.antigravity)
          ? settings.providerInstances.antigravity
          : {};
      const prevAgyCfg =
        prevAgy.config && typeof prevAgy.config === "object" && !Array.isArray(prevAgy.config)
          ? prevAgy.config
          : {};
      settings.providerInstances.antigravity = {
        ...prevAgy,
        driver: "antigravity",
        enabled: true,
        config: {
          ...prevAgyCfg,
          authMethod: "oauth-personal",
          binaryPath: agylbT3Shim,
        },
      };
    }

    settings.textGenerators =
      settings.textGenerators && typeof settings.textGenerators === "object" && !Array.isArray(settings.textGenerators)
        ? settings.textGenerators
        : {};
    settings.textGenerators.agentlb = {
      kind: "openaiCompatible",
      label: "AgentLB",
      baseUrl: `${urlStr}/v1`,
      apiKey: key,
      enabled: true,
    };

    settings.usageLimitSources =
      settings.usageLimitSources && typeof settings.usageLimitSources === "object" && !Array.isArray(settings.usageLimitSources)
        ? settings.usageLimitSources
        : {};
    settings.usageLimitSources.agentlb = {
      kind: "http",
      label: "AgentLB Pool",
      url: `${urlStr}/api/t3code/usage`,
      managementKey: key,
      enabled: true,
    };

    fs.mkdirSync(userdata, { recursive: true, mode: 0o700 });
    writeJsonSafe(cfgPath, settings, 0o600);
    console.log(`[OK] Skonfigurowano T3 Code (${cfgPath}).`);
    return true;
  } catch (err) {
    console.warn(`[Ostrzeżenie] Nie udało się skonfigurować T3 Code: ${err.message}`);
    return false;
  }
}

function configureOpenClaw(urlStr, key) {
  const home = os.homedir();
  const clawDir = path.join(home, ".openclaw");
  if (!hasCommand("openclaw") && !fs.existsSync(clawDir)) return false;
  const cfgPath = path.join(clawDir, "openclaw.json");
  try {
    const cfg = fs.existsSync(cfgPath) ? JSON.parse(stripJsonComments(fs.readFileSync(cfgPath, "utf8"))) : {};
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new Error("openclaw.json nie jest obiektem JSON");
    cfg.models = cfg.models || {};
    cfg.models.providers = cfg.models.providers || {};
    cfg.models.providers.agentlb = {
      baseUrl: `${urlStr}/v1`,
      api: "openai-completions",
      apiKey: key,
    };
    fs.mkdirSync(clawDir, { recursive: true, mode: 0o700 });
    writeJsonSafe(cfgPath, cfg, 0o600);
    console.log(`[OK] Skonfigurowano OpenClaw (${cfgPath}).`);
    return true;
  } catch (err) {
    console.warn(`[Ostrzeżenie] Nie udało się skonfigurować OpenClaw: ${err.message}`);
    return false;
  }
}

function writeHermesEnv(hermesDir, urlStr, key) {
  fs.mkdirSync(hermesDir, { recursive: true, mode: 0o700 });
  const envPath = path.join(hermesDir, ".env");
  const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const kept = existing
    .split(/\r?\n/)
    .filter((l) => l !== "" && !/^\s*(?:export\s+)?(AGENT_LB_API_KEY|AGENTLB_API_KEY|AGENT_LB_URL)=/.test(l));
  kept.push(`AGENT_LB_URL=${urlStr}`);
  kept.push(`AGENT_LB_API_KEY=${key}`);
  backupPath(envPath);
  writeTextAtomic(envPath, `${kept.join("\n")}\n`, 0o600);
  console.log(`[OK] Zaktualizowano ${envPath} (Hermes Agent).`);
}

function configureHermes(urlStr, key) {
  const home = os.homedir();
  const hermesDir = path.join(home, ".hermes");
  if (!hasCommand("hermes") && !fs.existsSync(hermesDir)) return false;
  const hasFullHermes =
    !isWin &&
    (hasCommand("hermes") ||
      fs.existsSync(path.join(hermesDir, "hermes-agent")) ||
      fs.existsSync(path.join(hermesDir, "installs")) ||
      Boolean(process.env.HERMES_SETUP_PYTHON));
  if (!hasFullHermes) {
    try {
      writeHermesEnv(hermesDir, urlStr, key);
      return true;
    } catch (err) {
      console.warn(`[Ostrzeżenie] Nie udało się skonfigurować Hermes Agent: ${err.message}`);
      return false;
    }
  }
  const local = path.join(__dirname, "hermes-setup.sh");
  const env = { ...process.env, AGENT_LB_URL: urlStr, AGENT_LB_API_KEY: key };
  try {
    if (fs.existsSync(local)) {
      execFileSync("bash", [local, "--url", urlStr], { env, stdio: "inherit" });
    } else {
      execFileSync("bash", ["-o", "pipefail", "-c", 'curl -fsSL "$AGENT_LB_URL/hermes-setup.sh" | bash -s -- --url "$AGENT_LB_URL"'], { env, stdio: "inherit" });
    }
    return true;
  } catch (err) {
    try {
      writeHermesEnv(hermesDir, urlStr, key);
      return true;
    } catch (fallbackErr) {
      console.warn(`[Ostrzeżenie] Nie udało się skonfigurować Hermes Agent (pomijam): ${err.message}; ${fallbackErr.message}`);
      return false;
    }
  }
}

function configureHerdr() {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const herdrDir = isWin ? path.join(appData, "herdr") : path.join(home, ".config", "herdr");
  const hasBin = hasCommand("herdr");
  if (!hasBin && !fs.existsSync(herdrDir)) return null;
  const installed = [];
  if (hasBin) {
    const candidates = [
      ["claude", hasCommand("claude") || fs.existsSync(path.join(home, ".claude"))],
      ["codex", hasCommand("codex") || fs.existsSync(path.join(home, ".codex"))],
      ["opencode", hasCommand("opencode") || fs.existsSync(path.join(home, ".config", "opencode"))],
      ["agy", hasCommand("agy") || fs.existsSync(path.join(home, ".local", "bin", isWin ? "agylb.cmd" : "agylb"))],
    ];
    for (const [agent, present] of candidates) {
      if (!present) continue;
      try {
        execFileSync("herdr", ["integration", "install", agent], {
          stdio: "ignore",
          timeout: 15000,
        });
        installed.push(agent);
      } catch {
        // Older Herdr versions may not know every agent; stay non-fatal.
      }
    }
    if (installed.length) {
      console.log(`[OK] Zintegrowano Herdr dla wykrytych agentów: ${installed.join(", ")}.`);
    }
  }
  return { detected: true, installed };
}

// Codex configuration.  The codex-lb provider is made the top-level default,
// so a plain `codex` goes through AgentLB without exporting OPENAI_BASE_URL /
// OPENAI_API_KEY for the whole shell (that silently redirected every other
// OpenAI client too).  Codex >= 0.160 rejects `profile = "…"` and
// `[profiles.<name>]` in config.toml when --profile is used; profiles live in
// <CODEX_HOME>/<name>.config.toml, so `--profile codexlb` gets that file.
const CODEX_MODEL = "gpt-5.6-sol";
const CODEX_PROFILE_HEADER = "# zarzadzane przez setup AgentLB (profil codexlb)";

function stripCodexManagedBlocks(text) {
  const out = [];
  let skip = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^# >>> codexlb/.test(line)) {
      skip = true;
      continue;
    }
    if (/^# <<< codexlb/.test(line)) {
      skip = false;
      continue;
    }
    if (!skip) out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

// Returns { toml, ownDefault }: ownDefault is true when the user already picks
// a default provider/profile themselves, which the installer then leaves alone.
function buildCodexToml(original, url) {
  const rest = stripCodexManagedBlocks(original).replace(/^\n+/, "");
  const firstTable = rest.search(/^\s*\[/m);
  const topLevel = firstTable === -1 ? rest : rest.slice(0, firstTable);
  const ownDefault = /^\s*(profile|model_provider)\s*=/m.test(topLevel);
  let head = "";
  if (!ownDefault) {
    head = "# >>> codexlb-default >>> (zarzadzane przez setup)\n";
    head += 'model_provider = "codex-lb"\n';
    if (!/^\s*model\s*=/m.test(topLevel)) head += `model = "${CODEX_MODEL}"\n`;
    head += "# <<< codexlb-default <<<\n\n";
  }
  let toml = head + (rest.trim() ? rest.replace(/\s*$/, "\n") : "");
  if (!/^\s*\[model_providers\.codex-lb\]/m.test(rest)) {
    toml += `\n# >>> codexlb >>> (zarzadzane przez setup)\n[model_providers.codex-lb]\nname = "openai"\nbase_url = "${url}/backend-api/codex"\nwire_api = "responses"\nsupports_websockets = false\nrequires_openai_auth = true\nenv_key = "CODEX_LB_API_KEY"\n# <<< codexlb <<<\n`;
  }
  return { toml, ownDefault };
}

function codexProfileFile() {
  return `${CODEX_PROFILE_HEADER}\nmodel = "${CODEX_MODEL}"\nmodel_provider = "codex-lb"\nmodel_reasoning_effort = "xhigh"\n`;
}

function shQuote(value) {
  const single = String.fromCharCode(39);
  const double = String.fromCharCode(34);
  return (
    single +
    String(value).replaceAll(
      single,
      single + double + single + double + single,
    ) +
    single
  );
}

function setCustomHeader(existing, name, value) {
  const target = `${name.toLowerCase()}:`;
  const lines = String(existing || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const kept = lines.filter((l) => !l.toLowerCase().startsWith(target));
  kept.push(`${name}: ${value}`);
  return kept.join("\n");
}

function removeCustomHeader(existing, name) {
  const target = `${name.toLowerCase()}:`;
  const lines = String(existing || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const kept = lines.filter((l) => !l.toLowerCase().startsWith(target));
  return kept.length > 0 ? kept.join("\n") : undefined;
}

function proxyCustomHeaders(key, existing) {
  return setCustomHeader(existing, "x-api-key", key);
}

function keyFromCustomHeaders(value) {
  for (const line of String(value || "").split(/\r?\n/)) {
    const match = /^x-api-key\s*:\s*(.+?)\s*$/i.exec(line);
    if (match) return match[1];
  }
  return "";
}

function removeMarkedSource(rcPath) {
  if (!fs.existsSync(rcPath)) return;
  const text = fs.readFileSync(rcPath, "utf8");
  const cleaned = text.replace(
    /\n?[^\n]*# (?:agent-lb|claude-lb)[^\n]*\n?/gi,
    "\n",
  );
  if (cleaned !== text)
    writeTextAtomic(rcPath, cleaned, fs.statSync(rcPath).mode & 0o777);
}

function uninstallClientSettings() {
  const home = os.homedir();
  const claudePath = path.join(home, ".claude", "settings.json");
  const settings = safeReadJson(claudePath);
  if (settings) {
    if (settings.env && typeof settings.env === "object") {
      delete settings.env.ANTHROPIC_BASE_URL;
      delete settings.env.ANTHROPIC_API_KEY;
      const rem = removeCustomHeader(
        settings.env.ANTHROPIC_CUSTOM_HEADERS,
        "x-api-key",
      );
      if (rem) settings.env.ANTHROPIC_CUSTOM_HEADERS = rem;
      else delete settings.env.ANTHROPIC_CUSTOM_HEADERS;
      if (Object.keys(settings.env).length === 0) delete settings.env;
    }
    writeJsonSafe(claudePath, settings);
  }
  for (const vscodeDir of vscodeSettingsDirs()) {
    const vscodePath = path.join(vscodeDir, "settings.json");
    const vs = safeReadJson(vscodePath);
    if (!vs) continue;
    if (Array.isArray(vs["claudeCode.environmentVariables"])) {
      let envVars = vs["claudeCode.environmentVariables"].filter(
        (e) =>
          e &&
          typeof e === "object" &&
          e.name !== "ANTHROPIC_BASE_URL" &&
          e.name !== "ANTHROPIC_API_KEY" &&
          e.name !== "ANTHROPIC_AUTH_TOKEN",
      );
      const customHdr = envVars.find(
        (e) => e.name === "ANTHROPIC_CUSTOM_HEADERS",
      )?.value;
      const rem = removeCustomHeader(customHdr, "x-api-key");
      envVars = envVars.filter((e) => e.name !== "ANTHROPIC_CUSTOM_HEADERS");
      if (rem) envVars.push({ name: "ANTHROPIC_CUSTOM_HEADERS", value: rem });
      if (envVars.length > 0) vs["claudeCode.environmentVariables"] = envVars;
      else delete vs["claudeCode.environmentVariables"];
    } else {
      delete vs["claudeCode.environmentVariables"];
    }
    delete vs["claudeCode.disableLoginPrompt"];
    delete vs["claudeCode.hideOnboarding"];
    writeJsonSafe(vscodePath, vs);
  }
  const codexPath = path.join(home, ".codex", "config.json");
  const codex = safeReadJson(codexPath);
  if (codex && Object.hasOwn(codex, "base_url")) {
    delete codex.base_url;
    writeJsonSafe(codexPath, codex, 0o600);
  }
  const codexProfilePath = path.join(home, ".codex", "codexlb.config.toml");
  try {
    if (fs.readFileSync(codexProfilePath, "utf-8").startsWith(CODEX_PROFILE_HEADER))
      fs.unlinkSync(codexProfilePath);
  } catch {}
  const codexTomlPath = path.join(home, ".codex", "config.toml");
  if (fs.existsSync(codexTomlPath)) {
    try {
      fs.writeFileSync(
        codexTomlPath,
        stripCodexManagedBlocks(fs.readFileSync(codexTomlPath, "utf-8")).trim() + "\n",
      );
    } catch (err) {
      console.warn(
        `[Ostrzeżenie] Nie udało się wyczyścić ~/.codex/config.toml: ${err.message}`,
      );
    }
  }
  const aiderPath = path.join(home, ".aider.conf.yml");
  if (fs.existsSync(aiderPath)) {
    try {
      const cleanedAider = stripAiderManagedBlocks(fs.readFileSync(aiderPath, "utf8")).trim();
      writeTextAtomic(aiderPath, cleanedAider ? `${cleanedAider}\n` : "", 0o600);
    } catch (err) {
      console.warn(`[Ostrzeżenie] Nie udało się wyczyścić ~/.aider.conf.yml: ${err.message}`);
    }
  }
  const ocCfgPath = path.join(home, ".config", "opencode", "opencode.json");
  const ocCfg = safeReadJson(ocCfgPath);
  if (ocCfg && typeof ocCfg === "object" && !Array.isArray(ocCfg)) {
    let changed = false;
    if (ocCfg.provider && typeof ocCfg.provider === "object" && Object.hasOwn(ocCfg.provider, "agentlb")) {
      delete ocCfg.provider.agentlb;
      changed = true;
    }
    if (ocCfg.providers && typeof ocCfg.providers === "object" && Object.hasOwn(ocCfg.providers, "agentlb")) {
      delete ocCfg.providers.agentlb;
      changed = true;
    }
    if (changed) writeTextAtomic(ocCfgPath, JSON.stringify(ocCfg, null, 2) + "\n", 0o600);
  }
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  for (const authPath of [
    path.join(home, ".local", "share", "opencode", "auth.json"),
    ...(isWin ? [path.join(appData, "opencode", "auth.json")] : []),
  ]) {
    const ocAuth = safeReadJson(authPath);
    if (ocAuth && typeof ocAuth === "object" && !Array.isArray(ocAuth) && Object.hasOwn(ocAuth, "agentlb")) {
      delete ocAuth.agentlb;
      writeTextAtomic(authPath, JSON.stringify(ocAuth, null, 2) + "\n", 0o600);
    }
  }
  const clawPath = path.join(home, ".openclaw", "openclaw.json");
  const clawCfg = safeReadJson(clawPath);
  if (clawCfg?.models?.providers && typeof clawCfg.models.providers === "object" && Object.hasOwn(clawCfg.models.providers, "agentlb")) {
    delete clawCfg.models.providers.agentlb;
    writeTextAtomic(clawPath, JSON.stringify(clawCfg, null, 2) + "\n", 0o600);
  }
  const hermesEnvPath = path.join(home, ".hermes", ".env");
  if (fs.existsSync(hermesEnvPath)) {
    try {
      const rawHermes = fs.readFileSync(hermesEnvPath, "utf8");
      const cleanedHermes = rawHermes
        .split(/\r?\n/)
        .filter((l) => !/^\s*(?:export\s+)?(AGENT_LB_API_KEY|AGENTLB_API_KEY|AGENT_LB_URL)=/.test(l))
        .join("\n");
      if (cleanedHermes !== rawHermes) writeTextAtomic(hermesEnvPath, cleanedHermes, 0o600);
    } catch (err) {
      console.warn(`[Ostrzeżenie] Nie udało się wyczyścić ~/.hermes/.env: ${err.message}`);
    }
  }
  const t3Home = (process.env.T3CODE_HOME || "").trim().replace(/[\\/]+$/, "") || path.join(home, ".t3");
  const t3Path = path.join(t3Home, "userdata", "settings.json");
  const t3Cfg = safeReadJson(t3Path);
  if (t3Cfg && typeof t3Cfg === "object" && !Array.isArray(t3Cfg)) {
    let t3Changed = false;
    for (const sec of ["textGenerators", "usageLimitSources"]) {
      if (t3Cfg[sec] && typeof t3Cfg[sec] === "object" && Object.hasOwn(t3Cfg[sec], "agentlb")) {
        delete t3Cfg[sec].agentlb;
        t3Changed = true;
      }
    }
    if (t3Cfg.providerInstances && typeof t3Cfg.providerInstances === "object") {
      const remMap = {
        claudeAgent: new Set(["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_CUSTOM_HEADERS"]),
        codex: new Set(["CODEX_BASE_URL", "OPENAI_BASE_URL", "OPENAI_API_KEY", "CODEX_LB_API_KEY"]),
      };
      for (const [instId, keys] of Object.entries(remMap)) {
        const inst = t3Cfg.providerInstances[instId];
        if (inst && typeof inst === "object" && Array.isArray(inst.environment)) {
          const nextEnv = inst.environment.filter((e) => !(e && typeof e === "object" && keys.has(e.name)));
          if (nextEnv.length !== inst.environment.length) {
            inst.environment = nextEnv;
            t3Changed = true;
          }
        }
      }
      const agylbBase = (process.env.AGYLB_HOME || "").trim().replace(/[\\/]+$/, "") || path.join(home, ".local", "share", "agylb");
      const agylbT3Shims = process.platform === "win32"
        ? [path.join(agylbBase, "t3", "agy.exe"), path.join(agylbBase, "t3", "agy.cmd")]
        : [path.join(agylbBase, "t3", "agy")];
      const agyInst = t3Cfg.providerInstances.antigravity;
      const agyBin = agyInst && typeof agyInst === "object" && agyInst.config && typeof agyInst.config === "object"
        ? agyInst.config.binaryPath
        : "";
      if (
        typeof agyBin === "string" &&
        agylbT3Shims.some((shimPath) =>
          process.platform === "win32"
            ? agyBin.toLowerCase() === shimPath.toLowerCase()
            : agyBin === shimPath
        )
      ) {
        delete agyInst.config.binaryPath;
        const cfgKeys = Object.keys(agyInst.config).filter((k) => k !== "authMethod");
        const instKeys = Object.keys(agyInst).filter((k) => !["driver", "enabled", "config"].includes(k));
        if (cfgKeys.length === 0 && instKeys.length === 0) {
          delete t3Cfg.providerInstances.antigravity;
        }
        t3Changed = true;
      }
    }
    if (t3Changed) writeTextAtomic(t3Path, JSON.stringify(t3Cfg, null, 2) + "\n", 0o600);
  }
  for (const file of [
    path.join(home, ".config", "agent-lb.env"),
    path.join(home, ".config", "claude-lb.env"),
  ]) {
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch (err) {
      console.warn(
        `[Ostrzeżenie] Nie udało się usunąć ${file}: ${err.message}`,
      );
    }
  }
  for (const rc of [".bashrc", ".zshrc", ".profile"])
    removeMarkedSource(path.join(home, rc));
  if (isWin) {
    try {
      execFileSync("powershell.exe", [
        "-NoProfile",
        "-Command",
        "'ANTHROPIC_BASE_URL','ANTHROPIC_API_KEY','ANTHROPIC_CUSTOM_HEADERS','CODEX_LB_API_KEY','CODEX_BASE_URL','OPENAI_BASE_URL','OPENAI_API_KEY','AGENT_LB_API_KEY' | ForEach-Object { [Environment]::SetEnvironmentVariable($_, $null, 'User') }",
      ]);
    } catch (err) {
      console.warn(
        `[Ostrzeżenie] Nie udało się usunąć zmiennych Windows: ${err.message}`,
      );
    }
  }
  removeGrokSetup();
  console.log(
    "Usunięto ustawienia Agent-LB. Plik .credentials.json pozostawiono bez zmian.",
  );
  const legacy = legacyBackups();
  if (legacy.length > 0) {
    console.log(
      "\nStare kopie zapasowe z poprzednich wersji instalatora mogą zawierać klucz AgentLB.\n" +
        "Nie usuwam ich automatycznie — przejrzyj i usuń ręcznie:",
    );
    for (const file of legacy) console.log(`  ${file}`);
  }
}

// Timestamped copies (<file>.bak-<ms>) written by earlier installer versions.

const GROK_BLOCK_BEGIN = "# >>> agentlb-grok >>> (zarzadzane przez setup)";
const GROK_BLOCK_END = "# <<< agentlb-grok <<<";

function grokConfigPath() {
  return path.join(os.homedir(), ".grok", "config.toml");
}

function grokPresent() {
  const home = os.homedir();
  const candidates = [
    path.join(home, ".local", "bin", "grok"),
    path.join(home, ".local", "bin", "grok.exe"),
    path.join(home, ".grok", "bin", "grok"),
    path.join(home, ".grok", "bin", "grok.exe"),
    path.join(home, ".grok", "config.toml"),
    path.join(home, ".grok", "auth.json"),
  ];
  const localApp = process.env.LOCALAPPDATA;
  if (localApp) candidates.push(path.join(localApp, "grok", "bin", "grok.exe"));
  return hasCommand("grok") || candidates.some((p) => fs.existsSync(p));
}

function grokHasLogin() {
  try {
    return fs.statSync(path.join(os.homedir(), ".grok", "auth.json")).size > 2;
  } catch {
    return false;
  }
}

function stripGrokBlock(text) {
  return String(text || "").replace(
    /^# >>> agentlb-grok >>>[^\r\n]*\r?\n(?:.*\r?\n)*?# <<< agentlb-grok <<<\r?\n?/gm,
    "",
  );
}

function grokModelsDefault(text) {
  let inModels = false;
  for (const line of String(text || "").split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      if (inModels) return null;
      inModels = /^\s*\[models\]\s*$/.test(line);
      continue;
    }
    if (!inModels) continue;
    const match = /^\s*default\s*=\s*"([^"]*)"\s*$/.exec(line);
    if (match) return match[1];
  }
  return null;
}

function grokHasUserModelEntry(text, id) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^\\s*\\[model\\.(?:"${escaped}"|${escaped})\\]\\s*$`, "m");
  return re.test(String(text || ""));
}

function grokBlock(url, withDefault, remoteModels = [], existingToml = "") {
  const base = `${String(url).replace(/\/+$/, "")}/v1`;
  if (/["\\\r\n]/.test(base)) {
    throw new Error("adres stacji zawiera znak, którego nie wpiszę do konfiguracji Grok");
  }
  const lines = [GROK_BLOCK_BEGIN];
  if (withDefault) {
    lines.push("[models]", 'default = "agentlb-grok"', "");
  }
  lines.push(
    '[model."agentlb-grok"]',
    'model = "grok-4.7"',
    `base_url = "${base}"`,
    'env_key = "AGENT_LB_API_KEY"',
    'api_backend = "chat_completions"',
    'name = "AgentLB"',
  );
  const seen = new Set(["agentlb-grok"]);
  for (const item of Array.isArray(remoteModels) ? remoteModels : []) {
    const id = item && typeof item.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id) || !/^[A-Za-z0-9._:/-]{1,100}$/.test(id)) continue;
    if (/^grok(?:-|$)/i.test(id)) continue;
    if (grokHasUserModelEntry(existingToml, id)) continue;
    seen.add(id);
    const safeName =
      String(item.name || id)
        .replace(/["\\\r\n\x00-\x1f\x7f]+/g, " ")
        .trim()
        .slice(0, 80) || id;
    lines.push(
      "",
      `[model."${id}"]`,
      `model = "${id}"`,
      `base_url = "${base}"`,
      'env_key = "AGENT_LB_API_KEY"',
      'api_backend = "chat_completions"',
      `name = "AgentLB (${safeName})"`,
    );
  }
  lines.push(GROK_BLOCK_END, "");
  return lines.join("\n");
}

function buildGrokToml(original, url, login, remoteModels = []) {
  let rest = stripGrokBlock(original).replace(/^\n+/, "");
  rest = rest.replace(/\n{3,}/g, "\n\n");
  const current = grokModelsDefault(rest);
  const ownDefault = login || (current != null && current !== "agentlb-grok");
  const withDefault = !ownDefault && !/^\s*\[models\]\s*$/m.test(rest);
  const block = grokBlock(url, withDefault, remoteModels, rest);
  const body = rest.trim() ? `${rest.replace(/\s*$/, "")}\n\n${block}` : block;
  return { toml: body.endsWith("\n") ? body : `${body}\n`, ownDefault, login };
}

function configureGrok(urlStr, remoteModels = []) {
  if (!grokPresent()) return false;
  const cfgPath = grokConfigPath();
  try {
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true, mode: 0o700 });
    const original = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : "";
    const built = buildGrokToml(original, urlStr, grokHasLogin(), remoteModels);
    if (built.toml !== original) {
      if (original) backupPath(cfgPath);
      writeTextAtomic(cfgPath, built.toml, 0o600);
    }
    if (built.login) {
      console.log("[OK] Grok jest już zalogowany. Zwykłe grok zostaje Twoje. Przez stację wpisz: grok -m agentlb-grok");
    } else if (built.ownDefault) {
      console.log("[OK] Grok ma już własny model. Przez stację wpisz: grok -m agentlb-grok");
    } else {
      console.log("[OK] Grok będzie korzystał z klucza stacji. Otwórz nowy terminal i wpisz grok.");
    }
    return true;
  } catch (err) {
    console.warn(`[Ostrzeżenie] Nie udało się skonfigurować Grok: ${err.message}`);
    return false;
  }
}

function removeGrokSetup() {
  const cfgPath = grokConfigPath();
  if (!fs.existsSync(cfgPath)) return;
  const original = fs.readFileSync(cfgPath, "utf8");
  let next = stripGrokBlock(original).replace(/^default = "agentlb-grok"\r?\n/gm, "");
  next = next.replace(/\n{3,}/g, "\n\n");
  if (!next.trim()) {
    try { fs.unlinkSync(cfgPath); } catch {}
    return;
  }
  if (!next.endsWith("\n")) next += "\n";
  if (next !== original) writeTextAtomic(cfgPath, next, 0o600);
}

function legacyBackups() {
  const home = os.homedir();
  const managed = [
    path.join(home, ".claude", "settings.json"),
    path.join(home, ".claude", ".credentials.json"),
    path.join(home, ".config", "agent-lb.env"),
    path.join(home, ".codex", "config.json"),
    path.join(home, ".codex", "config.toml"),
    path.join(home, ".bashrc"),
    path.join(home, ".zshrc"),
    ...vscodeSettingsDirs().map((d) => path.join(d, "settings.json")),
  ];
  const found = [];
  for (const file of managed) {
    let names;
    try {
      names = fs.readdirSync(path.dirname(file));
    } catch {
      continue;
    }
    const re = new RegExp(`^${path.basename(file).replace(/\./g, "\\.")}\\.bak-\\d+$`);
    for (const name of names)
      if (re.test(name)) found.push(path.join(path.dirname(file), name));
  }
  return found.sort();
}

function safeReadJson(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    return JSON.parse(stripJsonComments(raw));
  } catch (err) {
    console.warn(
      `[Ostrzeżenie] Nie można sparsować ${filePath}: ${err.message}. Zostanie utworzona kopia zapasowa.`,
    );
    return null;
  }
}

// ANTHROPIC_API_KEY switches Claude Code to API-key authentication and takes
// precedence over the OAuth session in .credentials.json.  That also changes
// which model catalogue and compaction/auth flow Claude Code uses.  Keep the
// subscription session active when it is present. Pass the LB credential as a
// custom x-api-key header so the remote proxy can authenticate the client
// without making Claude Code treat it as an Anthropic API key.
function hasOAuthSession(credentialsPath) {
  const data = safeReadJson(credentialsPath);
  const oauth = data?.claudeAiOauth || data?.oauth || data;
  return Boolean(
    oauth &&
    typeof oauth.accessToken === "string" &&
    oauth.accessToken.length > 0,
  );
}

function hasCommand(cmd) {
  if (!cmd || typeof cmd !== "string") return false;
  if (isWin) {
    try {
      execFileSync("where.exe", [cmd], { stdio: "ignore", timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  }
  if (cmd.includes("/")) {
    try {
      fs.accessSync(cmd, fs.constants.X_OK);
      return fs.statSync(cmd).isFile();
    } catch {
      return false;
    }
  }
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, cmd);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return true;
    } catch {}
  }
  return false;
}

function resolveWindowsCommand(cmd) {
  try {
    const out = execFileSync("where.exe", [cmd], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    });
    const candidates = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return (
      candidates.find((c) => /\.(exe|com)$/i.test(c)) ||
      candidates.find((c) => /\.(cmd|bat)$/i.test(c)) ||
      cmd
    );
  } catch {
    return cmd;
  }
}

function runCliSync(cmd, args, opts) {
  if (!isWin) return execFileSync(cmd, args, opts);
  const resolved = resolveWindowsCommand(cmd);
  if (/\.(exe|com)$/i.test(resolved)) {
    return execFileSync(resolved, args, opts);
  }
  // Windows .cmd/.bat shims cannot be executed directly via execFileSync on
  // Node >= 20.12.2 (CVE-2024-27980). Invoke cmd.exe /d /s /c with outer quotes
  // and windowsVerbatimArguments so paths/args with spaces survive intact
  // without shell:true or DEP0190.
  const quoteCmd = (value) => `"${String(value).replace(/"/g, '\\"')}"`;
  const cmdLine = [resolved, ...args]
    .map((part) => (/[\s"&|<>()^]/.test(part) ? quoteCmd(part) : part))
    .join(" ");
  return execFileSync(
    process.env.ComSpec || "cmd.exe",
    ["/d", "/s", "/c", `"${cmdLine}"`],
    { ...opts, windowsVerbatimArguments: true },
  );
}

function ensureCliPackage(cmdName, pkgName, title) {
  if (hasCommand(cmdName)) {
    let ver = "";
    try {
      ver = runCliSync(cmdName, ["--version"], {
        encoding: "utf-8",
        timeout: 5000,
      }).trim();
    } catch {}
    console.log(
      `[OK] ${title} (${cmdName}) jest zainstalowany: ${ver || "OK"}`,
    );
    return;
  }

  console.log(`[Wykryto brak] ${title} (${cmdName}) nie jest zainstalowany.`);
  if (skipInstall) {
    console.log(
      `  -> Pominięto automatyczną instalację (--skip-install). Zainstaluj: npm install -g ${pkgName}`,
    );
    return;
  }
  if (!hasCommand("npm")) {
    console.log(
      `  [Uwaga] Brak npm w PATH. Nie można automatycznie zainstalować ${pkgName}.`,
    );
    return;
  }

  console.log(`  -> Instaluję ${title} (${pkgName})...`);
  try {
    runCliSync("npm", ["install", "-g", pkgName], {
      stdio: "inherit",
      timeout: 90000,
    });
    console.log(`[OK] Pomyślnie zainstalowano ${title} (${cmdName}).`);
  } catch (err) {
    // No silent sudo: installing system-wide is the user's call.
    console.warn(
      `  [Uwaga] Nie udało się zainstalować ${pkgName} bez uprawnień administratora: ${err.message}.\n` +
        `  Zainstaluj ręcznie: ${isWin ? "" : "sudo "}npm install -g ${pkgName}`,
    );
  }
}

// agybridge runs AGY on this machine (its own Google login), so it is set up by
// a separate script; a failure there must not undo the proxy configuration.
function installAgyBridge() {
  console.log("\nInstaluję agybridge (AGY)...");
  if (isWin) {
    console.warn(
      "[AGY] agybridge wymaga Linuksa, macOS lub WSL — uruchom w WSL: curl -fsSL " +
        targetUrl +
        "/agy-setup.sh | bash",
    );
    return;
  }
  const local = path.join(__dirname, "agy-setup.sh");
  try {
    if (fs.existsSync(local)) {
      execFileSync("bash", [local, "--url", targetUrl, "--key", apiKey], {
        stdio: "inherit",
      });
    } else {
      execFileSync(
        "bash",
        [
          "-c",
          'curl -fsSL "$1/agy-setup.sh" | bash -s -- --url "$1" --key "$2"',
          "agy-setup",
          targetUrl,
          apiKey,
        ],
        { stdio: "inherit" },
      );
    }
  } catch (err) {
    console.warn(
      `[AGY] Instalacja agybridge nie powiodła się (reszta konfiguracji jest gotowa): ${err.message}`,
    );
  }
}

function hasExistingAgylb() {
  const home = os.homedir();
  const candidates = isWin
    ? [
        path.join(home, ".local", "bin", "agylb.py"),
        path.join(home, ".local", "bin", "agylb.cmd"),
        path.join(home, ".local", "bin", "agylb-yolo.cmd"),
        path.join(home, ".config", "agylb", "config.json"),
      ]
    : [
        path.join(home, ".local", "bin", "agylb"),
        path.join(home, ".local", "bin", "agylb-yolo"),
        path.join(home, ".config", "agylb", "config.json"),
      ];
  return candidates.some((p) => fs.existsSync(p));
}

function installAgylb() {
  const env = { ...process.env, AGENT_LB_URL: targetUrl, AGENT_LB_API_KEY: apiKey };
  if (isWin) {
    const local = path.join(__dirname, 'agylb-setup.ps1');
    if (fs.existsSync(local)) {
      execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', local, '-Url', targetUrl], { env, stdio: 'inherit' });
    } else {
      execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', '& ([scriptblock]::Create((irm ($env:AGENT_LB_URL + "/agylb-setup.ps1")))) -Url $env:AGENT_LB_URL'], { env, stdio: 'inherit' });
    }
    return;
  }
  const local = path.join(__dirname, 'agylb-setup.sh');
  if (fs.existsSync(local)) execFileSync('bash', [local], { env, stdio: 'inherit' });
  else execFileSync('bash', ['-o', 'pipefail', '-c', 'curl -fsSL "$AGENT_LB_URL/agylb-setup.sh" | bash'], { env, stdio: 'inherit' });
}

async function main() {
  console.log(
    "=== Konfigurator klienta Agent-LB dla Claude Code, Codex, Grok i IDE ===\n",
  );

  if (isWsl) {
    console.warn(
      "[Ostrzeżenie] Wykryto WSL. Ten proces zapisuje konfigurację w linuksowym profilu WSL, nie w C:\\Users\\... Windows. W PowerShell uruchom setup.ps1 bez potoku do bash.",
    );
  }

  if (uninstall) {
    uninstallClientSettings();
    return;
  }

  // 1. Sprawdzenie / zapytanie o klucz API
  let savedKeySource = "";
  if (!apiKey) {
    // Sprawdź czy nie ma zapisanego w ~/.claude/settings.json
    const claudeSettingsPath = path.join(
      os.homedir(),
      ".claude",
      "settings.json",
    );
    const existingClaudeSettings = safeReadJson(claudeSettingsPath);
    const savedKey =
      existingClaudeSettings?.env?.ANTHROPIC_API_KEY ||
      keyFromCustomHeaders(
        existingClaudeSettings?.env?.ANTHROPIC_CUSTOM_HEADERS,
      );
    if (savedKey) {
      apiKey = savedKey;
      savedKeySource = claudeSettingsPath;
    }
  }

  if (!apiKey) {
    // Sprawdź pliki env
    for (const envName of ["agent-lb.env", "claude-lb.env"]) {
      const p = path.join(os.homedir(), ".config", envName);
      if (fs.existsSync(p)) {
        try {
          const content = fs.readFileSync(p, "utf-8");
          const match = content.match(
            /export (?:AGENT_LB_API_KEY|CODEX_LB_API_KEY|ANTHROPIC_API_KEY)=["']?([^"'\r\n]+)/,
          );
          if (match && match[1]) {
            apiKey = match[1];
            savedKeySource = p;
            break;
          }
        } catch {}
      }
    }
  }

  if (
    apiKey &&
    (/^<.*>$/.test(apiKey) ||
      apiKey === "<KLUCZ_STACJI>" ||
      apiKey === "<KEY>" ||
      apiKey === "<TWÓJ_KLUCZ>")
  ) {
    apiKey = "";
    savedKeySource = "";
  }

  if (apiKey && savedKeySource) {
    if (process.stdin.isTTY) {
      const masked = apiKey.length > 9 ? `${apiKey.slice(0, 5)}...${apiKey.slice(-4)}` : "****";
      const entered = (
        await promptHidden(
          `Wykryto istniejącą instalację (${savedKeySource}, klucz ${masked}). Enter aby zachować lub wklej nowy klucz: `,
        )
      ).trim();
      console.log("");
      if (entered) apiKey = entered;
    } else {
      console.log(`Wykryto wcześniej zapisany klucz w ${savedKeySource}.`);
    }
  }

  if (!apiKey) {
    apiKey = await promptHidden(`Wklej klucz API z Agent-LB (${targetUrl}): `);
    console.log("");
  }

  if (
    apiKey &&
    (/^<.*>$/.test(apiKey) ||
      apiKey === "<KLUCZ_STACJI>" ||
      apiKey === "<KEY>" ||
      apiKey === "<TWÓJ_KLUCZ>")
  ) {
    apiKey = "";
  }

  if (!apiKey) {
    console.error("BŁĄD: Nie podano klucza API.");
    process.exit(1);
  }
  if (/[\r\n]/.test(apiKey)) {
    console.error("BŁĄD: Klucz API nie może zawierać znaku nowej linii.");
    process.exit(1);
  }

  // 2. Weryfikacja połączenia na żywo
  process.stdout.write(
    `Sprawdzam połączenie i poprawność klucza na ${targetUrl}... `,
  );
  try {
    await checkConnection(targetUrl, apiKey);
    console.log("OK!\n");
  } catch (err) {
    console.log("BŁĄD!");
    console.error(`\n${err.message}`);
    process.exit(1);
  }

  // Weryfikacja środowiska i instalacja narzędzi CLI
  if (
    !skipInstall &&
    process.env.NODE_ENV !== "test" &&
    !process.env.AGENT_LB_TEST
  ) {
    console.log("--- Weryfikacja środowiska i instalacja narzędzi CLI ---");
    ensureCliPackage("claude", "@anthropic-ai/claude-code", "Claude Code CLI");
    ensureCliPackage("codex", "@openai/codex", "OpenAI Codex CLI");
    console.log("--------------------------------------------------------\n");
  }

  // 3. Sesja OAuth — .credentials.json jest tylko czytany, nigdy zmieniany,
  // więc nie kopiujemy go (każda kopia to kolejny plik z tokenami logowania).
  const credsPath = path.join(os.homedir(), ".claude", ".credentials.json");
  const oauthSession = hasOAuthSession(credsPath);
  if (oauthSession) {
    console.log(
      "[OK] Zachowuję tryb OAuth Claude Code; klucz proxy przekazuję przez ANTHROPIC_CUSTOM_HEADERS.",
    );
  }

  // 4. Konfiguracja ~/.claude/settings.json (CLI Claude Code)
  const claudeDir = path.join(os.homedir(), ".claude");
  const claudeSettingsPath = path.join(claudeDir, "settings.json");
  try {
    if (!fs.existsSync(claudeDir)) {
      fs.mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
    }
    let claudeSettings = {};
    if (fs.existsSync(claudeSettingsPath)) {
      const parsed = safeReadJson(claudeSettingsPath);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("istniejący plik settings.json jest nieprawidłowy — pomijam, aby nie utracić danych");
      }
      claudeSettings = parsed;
    }
    claudeSettings.env = claudeSettings.env || {};
    claudeSettings.env.ANTHROPIC_BASE_URL = targetUrl;
    if (oauthSession) {
      delete claudeSettings.env.ANTHROPIC_API_KEY;
      claudeSettings.env.ANTHROPIC_CUSTOM_HEADERS = proxyCustomHeaders(
        apiKey,
        claudeSettings.env.ANTHROPIC_CUSTOM_HEADERS,
      );
    } else {
      claudeSettings.env.ANTHROPIC_API_KEY = apiKey;
      const rem = removeCustomHeader(
        claudeSettings.env.ANTHROPIC_CUSTOM_HEADERS,
        "x-api-key",
      );
      if (rem) claudeSettings.env.ANTHROPIC_CUSTOM_HEADERS = rem;
      else delete claudeSettings.env.ANTHROPIC_CUSTOM_HEADERS;
    }
    writeJsonSafe(claudeSettingsPath, claudeSettings, 0o600);
    console.log(`[OK] Zaktualizowano ${claudeSettingsPath} (CLI Claude Code).`);
  } catch (err) {
    console.warn(
      `[Ostrzeżenie] Nie udało się zaktualizować ~/.claude/settings.json: ${err.message}`,
    );
  }

  // 5. Konfiguracja oficjalnego rozszerzenia Claude Code w VS Code i edytorach VS Code-like
  const configuredIdes = [];
  if (!skipVscode) {
    const vscodeTargets = vscodeSettingsTargets();

    for (const target of vscodeTargets) {
      const dir = target.dir;
      if (
        fs.existsSync(dir) ||
        (target.isServer &&
          fs.existsSync(path.dirname(path.dirname(dir))))
      ) {
        try {
          fs.mkdirSync(dir, { recursive: true });
          const vscodeSettingsFile = path.join(dir, "settings.json");
          let vsSettings = {};
          if (fs.existsSync(vscodeSettingsFile)) {
            const parsed = safeReadJson(vscodeSettingsFile);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              console.warn(
                `[Ostrzeżenie] Pomijam ${target.label} (${vscodeSettingsFile}) — plik JSON jest nieprawidłowy.`,
              );
              continue;
            }
            vsSettings = parsed;
          }
          vsSettings["claudeCode.disableLoginPrompt"] = true;
          vsSettings["claudeCode.hideOnboarding"] = true;
          let envVars = Array.isArray(
            vsSettings["claudeCode.environmentVariables"],
          )
            ? vsSettings["claudeCode.environmentVariables"].filter(
                (e) => e && typeof e === "object",
              )
            : [];
          envVars = envVars.filter((e) => e.name !== "ANTHROPIC_BASE_URL");
          envVars.push({ name: "ANTHROPIC_BASE_URL", value: targetUrl });
          if (oauthSession) {
            envVars = envVars.filter(
              (e) =>
                e.name !== "ANTHROPIC_API_KEY" &&
                e.name !== "ANTHROPIC_AUTH_TOKEN",
            );
            const existingHdr = envVars.find(
              (e) => e.name === "ANTHROPIC_CUSTOM_HEADERS",
            )?.value;
            const updatedHdr = proxyCustomHeaders(apiKey, existingHdr);
            envVars = envVars.filter(
              (e) => e.name !== "ANTHROPIC_CUSTOM_HEADERS",
            );
            envVars.push({
              name: "ANTHROPIC_CUSTOM_HEADERS",
              value: updatedHdr,
            });
          } else {
            envVars = envVars.filter(
              (e) =>
                e.name !== "ANTHROPIC_API_KEY" &&
                e.name !== "ANTHROPIC_AUTH_TOKEN",
            );
            envVars.push({ name: "ANTHROPIC_API_KEY", value: apiKey });
            envVars.push({ name: "ANTHROPIC_AUTH_TOKEN", value: apiKey });
            const existingHdr = envVars.find(
              (e) => e.name === "ANTHROPIC_CUSTOM_HEADERS",
            )?.value;
            const rem = removeCustomHeader(existingHdr, "x-api-key");
            envVars = envVars.filter(
              (e) => e.name !== "ANTHROPIC_CUSTOM_HEADERS",
            );
            if (rem)
              envVars.push({ name: "ANTHROPIC_CUSTOM_HEADERS", value: rem });
          }
          vsSettings["claudeCode.environmentVariables"] = envVars;

          writeJsonSafe(vscodeSettingsFile, vsSettings, 0o600);
          console.log(
            `[OK] Skonfigurowano oficjalne rozszerzenie Claude Code w ${target.label} (${vscodeSettingsFile}).`,
          );
          if (!configuredIdes.includes(target.label)) configuredIdes.push(target.label);
        } catch (err) {
          console.warn(
            `[Ostrzeżenie] Nie udało się zaktualizować ${target.label} w ${dir}: ${err.message}`,
          );
        }
      }
    }
    if (configuredIdes.length === 0) {
      console.log(
        `[INFO] Nie wykryto katalogu VS Code ani pokrewnych edytorów — pominięto konfigurację rozszerzenia IDE.`,
      );
    }
  }

  // 5b. Konfiguracja OpenAI Codex CLI (~/.codex/config.json oraz config.toml)
  const codexDir = path.join(os.homedir(), ".codex");
  if (setupCodex || fs.existsSync(codexDir)) {
    const codexConfigFile = path.join(codexDir, "config.json");
    const codexTomlFile = path.join(codexDir, "config.toml");
    try {
      withFileTransaction((tx) => {
        if (!fs.existsSync(codexDir)) {
          fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });
        }
        let codexConfig = {};
        if (fs.existsSync(codexConfigFile)) {
          const parsed = safeReadJson(codexConfigFile);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("istniejący plik config.json jest nieprawidłowy — pomijam, aby nie utracić danych");
          }
          codexConfig = parsed;
        }
        codexConfig.base_url = `${targetUrl}/backend-api/codex`;
        tx.writeJson(codexConfigFile, codexConfig, 0o600);
        console.log(
          `[OK] Skonfigurowano ${codexConfigFile} (Codex CLI przekierowane na AgentLB).`,
        );

        const originalToml = fs.existsSync(codexTomlFile)
          ? fs.readFileSync(codexTomlFile, "utf-8")
          : "";
        const { toml, ownDefault } = buildCodexToml(originalToml, targetUrl);
        if (ownDefault) {
          console.log(
            `[INFO] ${codexTomlFile} ma już własny domyślny profil/dostawcę — nie zmieniam go. Przez AgentLB: codex --profile codexlb`,
          );
        }
        if (toml !== originalToml) {
          tx.writeText(codexTomlFile, toml, 0o600, { backup: true });
          console.log(
            `[OK] Skonfigurowano ${codexTomlFile} (dostawca codex-lb${ownDefault ? "" : " jako domyślny"}).`,
          );
        }
        const profileFile = path.join(codexDir, "codexlb.config.toml");
        const existingProfile = fs.existsSync(profileFile)
          ? fs.readFileSync(profileFile, "utf-8")
          : null;
        if (existingProfile === null || existingProfile.startsWith(CODEX_PROFILE_HEADER)) {
          if (existingProfile !== codexProfileFile())
            tx.writeText(profileFile, codexProfileFile(), 0o600);
        } else {
          console.log(`[INFO] ${profileFile} należy do użytkownika — nie zmieniam go.`);
        }
      });
    } catch (err) {
      console.warn(
        `[Ostrzeżenie] Nie udało się zaktualizować konfiguracji Codex CLI: ${err.message}`,
      );
    }
  }

  // 6. Zmienne systemowe / powłoki
  if (!skipEnv) {
    if (isWin) {
      try {
        const psQuote = (value) => String(value).replaceAll("'", "''");
        let winCmd =
          `[Environment]::SetEnvironmentVariable('ANTHROPIC_BASE_URL', '${psQuote(targetUrl)}', 'User'); ` +
          (oauthSession
            ? `[Environment]::SetEnvironmentVariable('ANTHROPIC_API_KEY', $null, 'User'); ` +
              `$currentHdr = [Environment]::GetEnvironmentVariable('ANTHROPIC_CUSTOM_HEADERS', 'User'); ` +
              `$hdrLines = @(); if ($currentHdr) { $hdrLines = $currentHdr -split '\\r?\\n' | Where-Object { $_ -and -not $_.ToLower().StartsWith('x-api-key:') } }; ` +
              `$hdrLines += 'x-api-key: ${psQuote(apiKey)}'; ` +
              `[Environment]::SetEnvironmentVariable('ANTHROPIC_CUSTOM_HEADERS', ($hdrLines -join [char]10), 'User')`
            : `[Environment]::SetEnvironmentVariable('ANTHROPIC_API_KEY', '${psQuote(apiKey)}', 'User'); ` +
              `$currentHdr = [Environment]::GetEnvironmentVariable('ANTHROPIC_CUSTOM_HEADERS', 'User'); ` +
              `if ($currentHdr) { $hdrLines = $currentHdr -split '\\r?\\n' | Where-Object { $_ -and -not $_.ToLower().StartsWith('x-api-key:') }; ` +
              `if ($hdrLines.Count -gt 0) { [Environment]::SetEnvironmentVariable('ANTHROPIC_CUSTOM_HEADERS', ($hdrLines -join [char]10), 'User') } ` +
              `else { [Environment]::SetEnvironmentVariable('ANTHROPIC_CUSTOM_HEADERS', $null, 'User') } }`);
        winCmd += `; [Environment]::SetEnvironmentVariable('CODEX_LB_API_KEY', '${psQuote(apiKey)}', 'User')`;
        winCmd += `; [Environment]::SetEnvironmentVariable('AGENT_LB_API_KEY', '${psQuote(apiKey)}', 'User')`;
        // Earlier versions exported OPENAI_* globally; drop them only when
        // they still hold exactly what this installer once wrote there.
        winCmd += `; if ([Environment]::GetEnvironmentVariable('OPENAI_API_KEY', 'User') -eq '${psQuote(apiKey)}') { [Environment]::SetEnvironmentVariable('OPENAI_API_KEY', $null, 'User') }`;
        winCmd += `; if ([Environment]::GetEnvironmentVariable('OPENAI_BASE_URL', 'User') -eq '${psQuote(targetUrl)}/v1') { [Environment]::SetEnvironmentVariable('OPENAI_BASE_URL', $null, 'User') }`;
        winCmd += `; if ([Environment]::GetEnvironmentVariable('CODEX_BASE_URL', 'User') -eq '${psQuote(targetUrl)}/backend-api/codex') { [Environment]::SetEnvironmentVariable('CODEX_BASE_URL', $null, 'User') }`;
        execFileSync("powershell.exe", ["-NoProfile", "-Command", winCmd]);
        console.log(
          `[OK] Zapisano zmienne środowiskowe w profilu użytkownika Windows.`,
        );
      } catch (err) {
        console.warn(
          `[Ostrzeżenie] Nie udało się ustawić zmiennych w Windows: ${err.message}`,
        );
      }
    } else {
      // Linux / macOS
      const configDir = path.join(os.homedir(), ".config");
      const envFile = path.join(configDir, "agent-lb.env");
      try {
        withFileTransaction((tx) => {
          if (!fs.existsSync(configDir))
            fs.mkdirSync(configDir, { recursive: true });
          // Claude Code reads its proxy settings from ~/.claude/settings.json and
          // Codex from the codexlb profile, so the shell only needs the key under
          // AgentLB-specific names.  Generic ANTHROPIC_* / OPENAI_* exports
          // redirected every SDK script and tool on the host to the proxy.
          let envContent = "# Agent-LB environment configuration\n";
          if (oauthSession) {
            envContent +=
              "unset ANTHROPIC_API_KEY  # preserve Claude Code OAuth session\n";
          }
          envContent += `export CODEX_LB_API_KEY=${shQuote(apiKey)}\n`;
          envContent += `export AGENT_LB_API_KEY=${shQuote(apiKey)}\n`;
          // The env file is wholly owned by the installer and holds only the
          // key, so it gets no backup copy.
          tx.writeText(envFile, envContent, 0o600);
          console.log(`[OK] Zapisano plik środowiskowy ${envFile}.`);

          // Podepnij pod .bashrc i .zshrc
          const srcLine = `. "${envFile}"  # agent-lb`;
          for (const rcName of [".bashrc", ".zshrc"]) {
            const rcPath = path.join(os.homedir(), rcName);
            if (fs.existsSync(rcPath)) {
              const rcContent = fs.readFileSync(rcPath, "utf-8");
              if (!rcContent.includes("# agent-lb")) {
                tx.writeText(
                  rcPath,
                  `${rcContent}${rcContent.endsWith("\n") ? "" : "\n"}${srcLine}\n`,
                  fs.statSync(rcPath).mode & 0o777,
                  { backup: true },
                );
                console.log(`[OK] Dopisano ładowanie zmiennych do ~/${rcName}.`);
              }
            }
          }
        });
      } catch (err) {
        console.warn(
          `[Ostrzeżenie] Nie udało się zapisać zmiennych powłoki: ${err.message}`,
        );
      }
    }
  }

  // 7. Próbne wywołanie claude (opcjonalne)
  if (runTest) {
    console.log("\nUruchamiam testowe sprawdzenie claude --version...");
    try {
      const testEnv = { ...process.env, ANTHROPIC_BASE_URL: targetUrl };
      if (oauthSession) {
        delete testEnv.ANTHROPIC_API_KEY;
        testEnv.ANTHROPIC_CUSTOM_HEADERS = proxyCustomHeaders(
          apiKey,
          testEnv.ANTHROPIC_CUSTOM_HEADERS,
        );
      } else {
        testEnv.ANTHROPIC_API_KEY = apiKey;
        const rem = removeCustomHeader(
          testEnv.ANTHROPIC_CUSTOM_HEADERS,
          "x-api-key",
        );
        if (rem) testEnv.ANTHROPIC_CUSTOM_HEADERS = rem;
        else delete testEnv.ANTHROPIC_CUSTOM_HEADERS;
      }
      const output = runCliSync("claude", ["--version"], {
        env: testEnv,
        encoding: "utf-8",
        timeout: 15000,
      });
      console.log(`Wynik: ${output.trim()}`);
    } catch (err) {
      console.warn(
        `[Test] Uwaga: polecenie 'claude' zwróciło błąd lub nie jest w PATH: ${err.message}`,
      );
    }
  }

  // 8. Opcjonalnie: prawdziwy AGY lokalnie przez agybridge oraz agylb
  if (withAgy) installAgyBridge();
  let agylbConfigured = false;
  if (withAgylb) {
    installAgylb();
    agylbConfigured = true;
  } else if (hasExistingAgylb()) {
    console.log("\nWykryto istniejące agylb — aktualizuję agylb i agylb-yolo...");
    try {
      installAgylb();
      agylbConfigured = true;
    } catch (err) {
      console.warn(
        `[Ostrzeżenie] Aktualizacja istniejącego agylb nie powiodła się (reszta konfiguracji jest gotowa): ${err.message}`,
      );
    }
  }

  // 9. Auto-wykryte popularne narzędzia (tylko gdy zainstalowane na tym hoście)
  const remoteModels = await fetchRemoteModels(targetUrl, apiKey);
  const configuredOpenCode = configureOpenCode(targetUrl, apiKey, remoteModels);
  const configuredAider = configureAider(targetUrl, apiKey);
  const configuredOpenClaw = configureOpenClaw(targetUrl, apiKey);
  const configuredHermes = configureHermes(targetUrl, apiKey);
  const configuredT3Code = configureT3Code(targetUrl, apiKey);
  const configuredGrok = configureGrok(targetUrl, remoteModels);
  const herdrResult = configureHerdr();

  // 10. Sprzątanie przestarzałych plików z wcześniejszych wersji (claude-lb)
  const cleanedLegacy = [];
  const homeDirCleanup = os.homedir();
  const activeEnvFile =
    process.env.AGENT_LB_ENV_FILE ||
    process.env.CLAUDE_LB_ENV_FILE ||
    path.join(homeDirCleanup, ".config", "agent-lb.env");
  const legacyEnvFile = path.join(homeDirCleanup, ".config", "claude-lb.env");
  if (
    !skipEnv &&
    path.resolve(activeEnvFile) !== path.resolve(legacyEnvFile) &&
    fs.existsSync(activeEnvFile) &&
    fs.existsSync(legacyEnvFile)
  ) {
    try {
      fs.unlinkSync(legacyEnvFile);
      cleanedLegacy.push("~/.config/claude-lb.env");
    } catch {}
  }
  if (!isWin && !skipEnv) {
    for (const rcName of [".bashrc", ".zshrc", ".profile"]) {
      const rcPath = path.join(homeDirCleanup, rcName);
      if (!fs.existsSync(rcPath)) continue;
      try {
        const rawRc = fs.readFileSync(rcPath, "utf8");
        if (/# claude-lb/.test(rawRc)) {
          const rcMode = fs.statSync(rcPath).mode & 0o777;
          const nextRc = rawRc
            .split("\n")
            .filter((line) => !line.includes("# claude-lb"))
            .join("\n");
          writeTextAtomic(rcPath, nextRc, rcMode);
          cleanedLegacy.push(`wpis # claude-lb w ${rcName}`);
        }
      } catch {}
    }
  }
  if (cleanedLegacy.length > 0) {
    console.log(`[OK] Usunięto przestarzałe elementy starej instalacji: ${cleanedLegacy.join(", ")}.`);
  }
  const oldBackups = legacyBackups();
  if (oldBackups.length > 0) {
    console.log(
      `[Info] Wykryto ${oldBackups.length} starych kopii *.bak-<czas> z poprzednich wersji instalatora (nowe aktualizacje utrzymują pojedynczą kopię .bak-agent-lb).`,
    );
  }

  console.log("\n=== Konfiguracja zakończona sukcesem! ===");
  console.log(
    "1. Claude Code CLI: będzie automatycznie łączyć się przez AgentLB w każdym terminalu.",
  );
  console.log(
    "2. Edytory IDE (" +
      (configuredIdes.length ? configuredIdes.join(", ") : "VS Code / Cursor / Windsurf / VSCodium / Antigravity") +
      "): po przeładowaniu okna użyją proxy i klucza.",
  );
  if (setupCodex || fs.existsSync(codexDir)) {
    console.log(
      "3. OpenAI Codex CLI: dostawca codex-lb (" +
        targetUrl +
        "/backend-api/codex) — 'codex' lub 'codex --profile codexlb'; klucz z CODEX_LB_API_KEY w nowym terminalu.",
    );
  }
  if (agylbConfigured) {
    console.log(
      "4. AGY (pula Google): 'agylb' (standardowe uprawnienia) lub 'agylb-yolo' (bez pytań o akceptację).",
    );
  }
  const extraTools = [];
  if (configuredT3Code) extraTools.push("T3 Code (providerInstances + Text Generator + Usage Limits)");
  if (configuredOpenCode) extraTools.push("OpenCode (provider 'agentlb')");
  if (herdrResult) {
    extraTools.push(
      herdrResult.installed.length
        ? `Herdr (hooki: ${herdrResult.installed.join(", ")})`
        : "Herdr (wykryty)",
    );
  }
  if (configuredAider) extraTools.push("Aider (~/.aider.conf.yml)");
  if (configuredOpenClaw) extraTools.push("OpenClaw (provider 'agentlb')");
  if (configuredHermes) extraTools.push("Hermes Agent (provider 'agentlb')");
  if (configuredGrok) extraTools.push("Grok (klucz stacji)");
  if (extraTools.length) {
    console.log("✔ Wykryte i skonfigurowane aplikacje: " + extraTools.join(", "));
  }
  console.log(
    "✔ Inne narzędzia (Cline, Continue, Roo Code): Base URL " +
      targetUrl +
      "/v1 (OpenAI) lub " +
      targetUrl +
      " (Anthropic), klucz stacji tc-...",
  );
}

main().catch((err) => {
  console.error("\nNieoczekiwany błąd:", err);
  process.exit(1);
});
