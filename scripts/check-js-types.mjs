#!/usr/bin/env node
// Verifies Phase 23 MOD-01 extracted ESM modules:
// 1. Confirms tsconfig.checkjs.json integrity, `// @ts-check` pragma, ESM syntax,
//    and resolvable relative imports across every listed module.
// 2. Runs `tsc -p tsconfig.checkjs.json --noEmit` whenever `tsc` is installed
//    (or fails if REQUIRE_TSC=1 and tsc is absent).

import { execFileSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSCONFIG_PATH = join(ROOT, 'tsconfig.checkjs.json');

function resolveTscBinary() {
  const localTsc = join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
  for (const candidate of [localTsc, 'tsc']) {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore', timeout: 10_000 });
      return candidate;
    } catch {
      // try next candidate
    }
  }
  return null;
}

const tsconfigRaw = await readFile(TSCONFIG_PATH, 'utf8');
const tsconfig = JSON.parse(tsconfigRaw);

if (!tsconfig?.compilerOptions?.allowJs || !tsconfig?.compilerOptions?.checkJs || !tsconfig?.compilerOptions?.noEmit) {
  console.error('tsconfig.checkjs.json must enable allowJs, checkJs, and noEmit');
  process.exit(1);
}

const files = Array.isArray(tsconfig.files) ? tsconfig.files : [];
if (files.length === 0) {
  console.error('tsconfig.checkjs.json must list at least one module in "files"');
  process.exit(1);
}

for (const relPath of files) {
  const absPath = join(ROOT, relPath);
  const src = await readFile(absPath, 'utf8');
  if (!/^\/\/\s*@ts-check\b/m.test(src.slice(0, 256))) {
    console.error(`${relPath}: missing // @ts-check directive`);
    process.exit(1);
  }
  execFileSync(process.execPath, ['--check', absPath], { stdio: 'pipe', timeout: 10_000 });

  for (const match of src.matchAll(/\bfrom\s+['"](\.[^'"]+)['"]/g)) {
    const spec = match[1];
    const target = resolve(dirname(absPath), spec);
    try {
      await access(target);
    } catch {
      console.error(`${relPath}: unresolved relative import "${spec}"`);
      process.exit(1);
    }
  }
}

const tscBin = resolveTscBinary();
if (tscBin) {
  execFileSync(tscBin, ['-p', TSCONFIG_PATH, '--noEmit'], { stdio: 'inherit', timeout: 60_000 });
  console.log(`[typecheck] tsc --noEmit --allowJs --checkJs PASS (${files.length} modules)`);
} else if (process.env.REQUIRE_TSC === '1') {
  console.error('[typecheck] REQUIRE_TSC=1 set but tsc binary was not found');
  process.exit(1);
} else {
  console.log(`[typecheck] Static @ts-check + ESM contract PASS (${files.length} modules; tsc not installed locally)`);
}
