// @ts-check
// Setup script asset loader, symlink boundary validator, shared installer core
// HTTP inliner (`setup/lib/common.{sh,js,ps1}`), and origin-baking responder
// extracted from src/server.js (Phase 23, MOD-01 & MOD-02).

import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveSetupOrigin } from './request-origin.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ASSET_CACHE_MAX = 64;
/** @type {Map<string, { mtimeMs: number, size: number, content: string }>} */
const assetCache = new Map();

const COMMON_SH_BLOCK_RE = /# __AGENTLB_COMMON_SH_BEGIN__[\s\S]*?# __AGENTLB_COMMON_SH_END__/;
const COMMON_JS_BLOCK_RE = /\/\/ __AGENTLB_COMMON_JS_BEGIN__[\s\S]*?\/\/ __AGENTLB_COMMON_JS_END__/;
const COMMON_PS1_BLOCK_RE = /# __AGENTLB_COMMON_PS1_BEGIN__[\s\S]*?# __AGENTLB_COMMON_PS1_END__/;

/**
 * Read a static asset with bounded mtime/size cache.
 *
 * @param {string} filePath
 * @returns {Promise<string | null>}
 */
export async function readCachedAsset(filePath) {
  let st;
  try {
    st = await stat(filePath);
  } catch {
    assetCache.delete(filePath);
    return null;
  }
  if (!st.isFile()) {
    assetCache.delete(filePath);
    return null;
  }
  const cached = assetCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.content;
  }
  try {
    const content = await readFile(filePath, 'utf8');
    if (assetCache.size >= ASSET_CACHE_MAX && !assetCache.has(filePath)) {
      const oldest = assetCache.keys().next().value;
      if (oldest !== undefined) assetCache.delete(oldest);
    }
    assetCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, content });
    return content;
  } catch {
    assetCache.delete(filePath);
    return null;
  }
}

/**
 * Safely resolve a file inside `baseDir` without escaping symlinks.
 *
 * @param {string} baseDir
 * @param {string} relPath
 * @returns {Promise<string | null>}
 */
async function readBoundedAsset(baseDir, relPath) {
  try {
    const baseReal = await realpath(baseDir);
    const basePrefix = baseReal.endsWith(sep) ? baseReal : baseReal + sep;
    const targetReal = await realpath(join(baseDir, relPath));
    if (targetReal !== baseReal && !targetReal.startsWith(basePrefix)) {
      return null;
    }
    return await readCachedAsset(targetReal);
  } catch {
    return null;
  }
}

/**
 * Inline `setup/lib/common.{sh,js,ps1}` into scripts served over HTTP so
 * `curl | bash`, `node -`, and `irm | iex` remain 100% standalone.
 *
 * @param {string} content
 * @param {string} ext
 * @param {string} setupDir
 * @returns {Promise<string>}
 */
export async function inlineSetupCommon(content, ext, setupDir) {
  if (ext === 'sh' && COMMON_SH_BLOCK_RE.test(content)) {
    const commonSh = await readBoundedAsset(setupDir, join('lib', 'common.sh'));
    if (commonSh !== null) {
      const cleaned = commonSh.replace(/^#!\/usr\/bin\/env bash\r?\n/, '');
      return content.replace(COMMON_SH_BLOCK_RE, () => cleaned.trimEnd());
    }
  }
  if (ext === 'js' && COMMON_JS_BLOCK_RE.test(content)) {
    const commonJs = await readBoundedAsset(setupDir, join('lib', 'common.js'));
    if (commonJs !== null) {
      const wrapped = [
        'const _agentlbCommon = (() => {',
        '  const module = { exports: {} };',
        '  const exports = module.exports;',
        commonJs.trimEnd(),
        '  return module.exports;',
        '})();',
      ].join('\n');
      return content.replace(COMMON_JS_BLOCK_RE, () => wrapped);
    }
  }
  if (ext === 'ps1' && COMMON_PS1_BLOCK_RE.test(content)) {
    const commonPs1 = await readBoundedAsset(setupDir, join('lib', 'common.ps1'));
    if (commonPs1 !== null) {
      return content.replace(COMMON_PS1_BLOCK_RE, () => commonPs1.replace(/^\uFEFF/, '').trimEnd());
    }
  }
  return content;
}

/**
 * Resolve candidate setup filenames for a requested route basename + extension.
 *
 * @param {string} scriptBase
 * @param {string} ext
 * @returns {{ ext: string, possibleNames: string[] }}
 */
export function resolveSetupAssetCandidates(scriptBase, ext) {
  if (scriptBase === 'agent-prompt') {
    return { ext: 'md', possibleNames: ['agent-prompt.md'] };
  }
  if (ext === 'md') {
    return { ext, possibleNames: [] };
  }
  if (scriptBase === 'agylb-setup') {
    return { ext, possibleNames: [`agylb-setup.${ext}`] };
  }
  if (scriptBase.startsWith('agy')) {
    return { ext, possibleNames: [`agy-setup.${ext}`] };
  }
  if (scriptBase === 'jcode-setup') {
    return { ext, possibleNames: [`jcode-setup.${ext}`] };
  }
  if (scriptBase.includes('hermes')) {
    return { ext, possibleNames: [`hermes-setup.${ext}`] };
  }
  if (scriptBase.includes('opencode')) {
    return { ext, possibleNames: [`opencode-setup.${ext}`] };
  }
  if (scriptBase.includes('claw')) {
    return { ext, possibleNames: [`claw-setup.${ext}`, `openclaw-setup.${ext}`] };
  }
  if (scriptBase.includes('orca')) {
    return { ext, possibleNames: [`orca-setup.${ext}`] };
  }
  if (scriptBase === 't3code-setup' || scriptBase === 't3-setup') {
    return { ext, possibleNames: [`t3code-setup.${ext}`] };
  }
  if (scriptBase === 'termux-setup' || scriptBase === 'android-setup') {
    return { ext: 'sh', possibleNames: ['termux-setup.sh'] };
  }
  if (scriptBase.includes('codex')) {
    return { ext, possibleNames: [`codex-setup.${ext}`, `codexlb-setup.${ext}`] };
  }
  return {
    ext,
    possibleNames: [
      `claude-setup.${ext}`,
      `setup.${ext}`,
      `agent-setup.${ext}`,
      `agent-lb-setup.${ext}`,
    ],
  };
}

/**
 * Serve unauthenticated `/setup/*` installer scripts with symlink containment,
 * shared-core inlining, and trusted origin baking.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{ scriptBase: string, rawExt?: string, config: Record<string, any> }} options
 * @returns {Promise<void>}
 */
export async function serveSetupScript(req, res, { scriptBase, rawExt, config }) {
  let initialExt = rawExt;
  if (!initialExt) {
    const ua = String(req.headers['user-agent'] || '').toLowerCase();
    initialExt = ua.includes('powershell') || ua.includes('pwsh') ? 'ps1' : 'sh';
  }
  const { ext, possibleNames } = resolveSetupAssetCandidates(scriptBase, initialExt);
  const configuredSetupDir =
    typeof config?.proxy?.setupDir === 'string' && config.proxy.setupDir.trim()
      ? resolve(config.proxy.setupDir.trim())
      : null;
  const scriptDirs = configuredSetupDir
    ? [configuredSetupDir]
    : [join(__dirname, '..', 'setup')];

  let content = null;
  let matchedDir = null;
  for (const dir of scriptDirs) {
    let baseReal;
    try {
      baseReal = await realpath(dir);
    } catch {
      continue;
    }
    const basePrefix = baseReal.endsWith(sep) ? baseReal : baseReal + sep;
    for (const name of possibleNames) {
      if (basename(name) !== name) continue;
      const candidate = join(dir, name);
      try {
        const targetReal = await realpath(candidate);
        if (targetReal !== baseReal && !targetReal.startsWith(basePrefix)) {
          continue;
        }
        const readContent = await readCachedAsset(targetReal);
        if (readContent !== null) {
          content = readContent;
          matchedDir = dir;
          break;
        }
      } catch {
        /* missing or unreadable setup asset */
      }
    }
    if (content !== null) break;
  }

  if (content === null) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end(
      req.method === 'HEAD'
        ? undefined
        : `setup script ${scriptBase}.${ext} not found on server`,
    );
    return;
  }

  content = content.replace(/^\uFEFF/, '');
  if (matchedDir) {
    content = await inlineSetupCommon(content, ext, matchedDir);
  }

  const originResult = resolveSetupOrigin(req, config);
  if (!originResult.ok) {
    res.writeHead(originResult.status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : originResult.error);
    return;
  }
  if (originResult.origin) {
    const currentOrigin = originResult.origin;
    content = content.replace(/http:\/\/localhost:3456/g, () => currentOrigin);
    content = content.replace(/__AGENT_LB_URL__/g, () => currentOrigin);
  }

  res.writeHead(200, {
    'Content-Type':
      ext === 'ps1'
        ? 'text/plain; charset=utf-8'
        : ext === 'js'
          ? 'application/javascript; charset=utf-8'
          : ext === 'md'
            ? 'text/markdown; charset=utf-8'
            : 'application/x-sh',
    'Cache-Control': 'no-store',
    Vary: 'Host, X-Forwarded-Host, X-Forwarded-Proto',
  });
  res.end(req.method === 'HEAD' ? undefined : content);
}
