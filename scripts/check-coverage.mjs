import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LINE_MIN = 80;
export const BRANCH_MIN = 70;

export const CRITICAL_MODULES = [
  'src/oauth.js',
  'src/mitm.js',
  'src/x509.js',
  'src/forward-target.js',
  'src/egress-guard.js',
  'src/agy-storage.js',
  'src/upstream-fetch.js',
  'src/tool-pair-sanitize.js',
  'src/adaptive-distribution.js',
  'src/account-pairing.js',
];

export const EXCLUDED_INTERACTIVE_ENTRYPOINTS = new Set([
  'src/index.js',
  'src/tui.js',
  'src/tui-remote.js',
]);

function normalizePath(sf, rootDir) {
  const trimmed = sf.trim();
  const isAbs = trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed);
  const rel = isAbs ? relative(rootDir, resolve(trimmed)) : trimmed;
  return rel.replaceAll('\\', '/').replace(/^\.\//, '');
}

function mergeMaps(target, source) {
  for (const [k, v] of source) {
    target.set(k, (target.get(k) || 0) + v);
  }
}

function finalizeRecord(entry) {
  const out = {
    file: entry.file,
    lf: entry.lf,
    lh: entry.lh,
    brf: entry.brf,
    brh: entry.brh,
    fnf: entry.fnf,
    fnh: entry.fnh,
  };
  if (entry.records > 1) {
    if (entry.hasDa) {
      out.lf = entry.da.size;
      let lh = 0;
      for (const hits of entry.da.values()) {
        if (hits > 0) lh++;
      }
      out.lh = lh;
    }
    if (entry.hasBrda) {
      out.brf = entry.brda.size;
      let brh = 0;
      for (const hits of entry.brda.values()) {
        if (hits > 0) brh++;
      }
      out.brh = brh;
    }
    if (entry.hasFn) {
      out.fnf = entry.fn.size;
      let fnh = 0;
      for (const name of entry.fn) {
        if ((entry.fnda.get(name) || 0) > 0) fnh++;
      }
      out.fnh = fnh;
    }
  }
  return out;
}

/**
 * Parse LCOV text into a Map<repoRelativePosixPath, { file, lf, lh, brf, brh, fnf, fnh }>.
 * Merges duplicate SF: records for the same file using DA/BRDA/FNDA detail lines when present,
 * or summing summary counters when only summary lines exist.
 */
export function parseLcov(text, rootDir = process.cwd()) {
  const accum = new Map();
  let cur = null;

  for (const rawLine of String(text || '').split(/\r?\n/)) {
    if (rawLine.startsWith('SF:')) {
      cur = {
        file: normalizePath(rawLine.slice(3), rootDir),
        lf: 0,
        lh: 0,
        brf: 0,
        brh: 0,
        fnf: 0,
        fnh: 0,
        da: new Map(),
        brda: new Map(),
        fn: new Set(),
        fnda: new Map(),
        hasDa: false,
        hasBrda: false,
        hasFn: false,
      };
    } else if (!cur) {
      continue;
    } else if (rawLine.startsWith('DA:')) {
      const [lineStr, hitsStr] = rawLine.slice(3).split(',');
      const hits = Number(hitsStr) || 0;
      cur.da.set(lineStr, (cur.da.get(lineStr) || 0) + hits);
      cur.hasDa = true;
    } else if (rawLine.startsWith('BRDA:')) {
      const parts = rawLine.slice(5).split(',');
      if (parts.length >= 4) {
        const key = `${parts[0]}:${parts[1]}:${parts[2]}`;
        const hits = parts[3] === '-' ? 0 : (Number(parts[3]) || 0);
        cur.brda.set(key, (cur.brda.get(key) || 0) + hits);
        cur.hasBrda = true;
      }
    } else if (rawLine.startsWith('FN:')) {
      const comma = rawLine.indexOf(',');
      if (comma !== -1) {
        cur.fn.add(rawLine.slice(comma + 1));
        cur.hasFn = true;
      }
    } else if (rawLine.startsWith('FNDA:')) {
      const comma = rawLine.indexOf(',');
      if (comma !== -1) {
        const hits = Number(rawLine.slice(5, comma)) || 0;
        const name = rawLine.slice(comma + 1);
        cur.fn.add(name);
        cur.fnda.set(name, (cur.fnda.get(name) || 0) + hits);
        cur.hasFn = true;
      }
    } else if (rawLine.startsWith('LF:')) {
      cur.lf = Number(rawLine.slice(3)) || 0;
    } else if (rawLine.startsWith('LH:')) {
      cur.lh = Number(rawLine.slice(3)) || 0;
    } else if (rawLine.startsWith('BRF:')) {
      cur.brf = Number(rawLine.slice(4)) || 0;
    } else if (rawLine.startsWith('BRH:')) {
      cur.brh = Number(rawLine.slice(4)) || 0;
    } else if (rawLine.startsWith('FNF:')) {
      cur.fnf = Number(rawLine.slice(4)) || 0;
    } else if (rawLine.startsWith('FNH:')) {
      cur.fnh = Number(rawLine.slice(4)) || 0;
    } else if (rawLine === 'end_of_record') {
      const existing = accum.get(cur.file);
      if (!existing) {
        accum.set(cur.file, { ...cur, records: 1 });
      } else {
        existing.records += 1;
        existing.lf += cur.lf;
        existing.lh += cur.lh;
        existing.brf += cur.brf;
        existing.brh += cur.brh;
        existing.fnf += cur.fnf;
        existing.fnh += cur.fnh;
        if (cur.hasDa) {
          mergeMaps(existing.da, cur.da);
          existing.hasDa = true;
        }
        if (cur.hasBrda) {
          mergeMaps(existing.brda, cur.brda);
          existing.hasBrda = true;
        }
        if (cur.hasFn) {
          for (const name of cur.fn) existing.fn.add(name);
          mergeMaps(existing.fnda, cur.fnda);
          existing.hasFn = true;
        }
      }
      cur = null;
    }
  }

  const files = new Map();
  for (const [file, entry] of accum) {
    files.set(file, finalizeRecord(entry));
  }
  return files;
}

function linePct(lh, lf) {
  return lf === 0 ? 0 : (lh / lf) * 100;
}

function branchPct(brh, brf) {
  return brf === 0 ? 100 : (brh / brf) * 100;
}

function funcPct(fnh, fnf) {
  return fnf === 0 ? 0 : (fnh / fnf) * 100;
}

function makeSummary(records) {
  let lf = 0;
  let lh = 0;
  let brf = 0;
  let brh = 0;
  let fnf = 0;
  let fnh = 0;
  for (const r of records) {
    lf += r.lf;
    lh += r.lh;
    brf += r.brf;
    brh += r.brh;
    fnf += r.fnf;
    fnh += r.fnh;
  }
  return {
    fileCount: records.length,
    lf,
    lh,
    brf,
    brh,
    fnf,
    fnh,
    linesPct: linePct(lh, lf),
    branchesPct: branchPct(brh, brf),
    funcsPct: funcPct(fnh, fnf),
  };
}

/**
 * Evaluate parsed LCOV records against critical module and aggregate src/ thresholds.
 */
export function evaluateCoverage(
  filesMap,
  {
    criticalModules = CRITICAL_MODULES,
    excludedEntrypoints = EXCLUDED_INTERACTIVE_ENTRYPOINTS,
    lineMin = LINE_MIN,
    branchMin = BRANCH_MIN,
    checkOverall = true,
  } = {},
) {
  const violations = [];
  const criticalRows = [];

  for (const mod of criticalModules) {
    const rec = filesMap.get(mod);
    if (!rec) {
      violations.push(`${mod}: missing from LCOV coverage report`);
      criticalRows.push({
        file: mod,
        present: false,
        lf: 0,
        lh: 0,
        brf: 0,
        brh: 0,
        fnf: 0,
        fnh: 0,
        linesPct: 0,
        branchesPct: 0,
        funcsPct: 0,
        ok: false,
      });
      continue;
    }

    const lPct = linePct(rec.lh, rec.lf);
    const bPct = branchPct(rec.brh, rec.brf);
    const fPct = funcPct(rec.fnh, rec.fnf);
    const modViolations = [];

    if (rec.fnh <= 0) {
      modViolations.push(`${mod}: FNH=${rec.fnh} (0 executed functions; blocks V8 0/0 branch illusion)`);
    }
    if (lPct < lineMin) {
      modViolations.push(`${mod}: lines ${lPct.toFixed(2)}% < ${lineMin.toFixed(2)}% (${rec.lh}/${rec.lf})`);
    }
    if (bPct < branchMin) {
      modViolations.push(`${mod}: branches ${bPct.toFixed(2)}% < ${branchMin.toFixed(2)}% (${rec.brh}/${rec.brf})`);
    }

    violations.push(...modViolations);
    criticalRows.push({
      file: mod,
      present: true,
      lf: rec.lf,
      lh: rec.lh,
      brf: rec.brf,
      brh: rec.brh,
      fnf: rec.fnf,
      fnh: rec.fnh,
      linesPct: lPct,
      branchesPct: bPct,
      funcsPct: fPct,
      ok: modViolations.length === 0,
    });
  }

  const allSrc = [];
  const serverSrc = [];
  const excludedPresent = [];

  for (const rec of filesMap.values()) {
    if (!rec.file.startsWith('src/') || !rec.file.endsWith('.js')) continue;
    allSrc.push(rec);
    if (excludedEntrypoints.has(rec.file)) {
      excludedPresent.push(rec.file);
    } else {
      serverSrc.push(rec);
    }
  }

  const rawSummary = makeSummary(allSrc);
  const serverSummary = { ...makeSummary(serverSrc), excludedFiles: excludedPresent.sort() };

  if (checkOverall) {
    if (serverSummary.fileCount === 0 || serverSummary.lf === 0) {
      violations.push('Overall loaded server/library src/: no files measured in LCOV report');
    } else {
      if (serverSummary.linesPct < lineMin) {
        violations.push(
          `Overall loaded server/library src/: lines ${serverSummary.linesPct.toFixed(2)}% < ${lineMin.toFixed(2)}% (${serverSummary.lh}/${serverSummary.lf})`,
        );
      }
      if (serverSummary.branchesPct < branchMin) {
        violations.push(
          `Overall loaded server/library src/: branches ${serverSummary.branchesPct.toFixed(2)}% < ${branchMin.toFixed(2)}% (${serverSummary.brh}/${serverSummary.brf})`,
        );
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    criticalRows,
    serverSummary,
    rawSummary,
  };
}

function collectTestFiles(dir, rootDir, results = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTestFiles(full, rootDir, results);
    } else if (entry.isFile() && entry.name.endsWith('.test.js')) {
      results.push(relative(rootDir, full).replaceAll('\\', '/'));
    }
  }
  return results;
}

function parseCliArgs(argv) {
  let checkOnly = null;
  let excludeTests = null;
  const positional = [];

  for (const arg of argv) {
    if (arg.startsWith('--check-only=')) {
      checkOnly = arg
        .slice('--check-only='.length)
        .split(',')
        .map((s) => s.trim().replaceAll('\\', '/').replace(/^\.\//, ''))
        .filter(Boolean);
    } else if (arg.startsWith('--exclude-tests=')) {
      excludeTests = new Set(
        arg
          .slice('--exclude-tests='.length)
          .split(',')
          .map((s) => s.trim().replaceAll('\\', '/').replace(/^\.\//, ''))
          .filter(Boolean),
      );
    } else {
      positional.push(arg);
    }
  }

  return { checkOnly, excludeTests, positional };
}

function formatTable(result, { checkOverall, lineMin, branchMin }) {
  const lines = [];
  lines.push('');
  lines.push('=== Coverage Gate Summary ===');
  lines.push(
    `${'Module'.padEnd(32)} ${'Lines'.padStart(16)} ${'Branches'.padStart(16)} ${'Funcs'.padStart(14)}  Status`,
  );
  lines.push('-'.repeat(90));

  for (const row of result.criticalRows) {
    const lStr = `${row.linesPct.toFixed(2)}% (${row.lh}/${row.lf})`;
    const bStr = `${row.branchesPct.toFixed(2)}% (${row.brh}/${row.brf})`;
    const fStr = `${row.fnh}/${row.fnf}`;
    const status = row.ok ? 'PASS' : 'FAIL';
    lines.push(
      `${row.file.padEnd(32)} ${lStr.padStart(16)} ${bStr.padStart(16)} ${fStr.padStart(14)}  ${status}`,
    );
  }

  lines.push('-'.repeat(90));
  const srv = result.serverSummary;
  const srvOk = srv.fileCount > 0 && srv.linesPct >= lineMin && srv.branchesPct >= branchMin;
  lines.push(
    `${`Server/lib src (${srv.fileCount} files)`.padEnd(32)} `
    + `${`${srv.linesPct.toFixed(2)}% (${srv.lh}/${srv.lf})`.padStart(16)} `
    + `${`${srv.branchesPct.toFixed(2)}% (${srv.brh}/${srv.brf})`.padStart(16)} `
    + `${`${srv.fnh}/${srv.fnf}`.padStart(14)}  ${checkOverall ? (srvOk ? 'PASS' : 'FAIL') : 'INFO'}`,
  );

  const raw = result.rawSummary;
  lines.push(
    `${`Raw all src (${raw.fileCount} files)`.padEnd(32)} `
    + `${`${raw.linesPct.toFixed(2)}% (${raw.lh}/${raw.lf})`.padStart(16)} `
    + `${`${raw.branchesPct.toFixed(2)}% (${raw.brh}/${raw.brf})`.padStart(16)} `
    + `${`${raw.fnh}/${raw.fnf}`.padStart(14)}  INFO`,
  );

  if (srv.excludedFiles.length > 0) {
    lines.push(`Excluded interactive CLI/TUI entrypoints: ${srv.excludedFiles.join(', ')}`);
  }
  lines.push(`Thresholds: lines >= ${lineMin}%, branches >= ${branchMin}%, FNH > 0 (critical modules)`);
  return lines.join('\n');
}

async function runCli() {
  const rootDir = process.cwd();
  const { checkOnly, excludeTests, positional } = parseCliArgs(process.argv.slice(2));

  let testFiles = positional;
  if (excludeTests && testFiles.length === 0) {
    const discovered = collectTestFiles(join(rootDir, 'test'), rootDir).sort();
    testFiles = discovered.filter((f) => !excludeTests.has(f));
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'agentlb-cov-'));
  const lcovPath = join(tmpDir, 'coverage.lcov');

  const nodeArgs = [
    '--import',
    './test/support/isolate-config.js',
    '--test',
    '--experimental-test-coverage',
    '--test-reporter=spec',
    '--test-reporter-destination=stdout',
    '--test-reporter=lcov',
    `--test-reporter-destination=${lcovPath}`,
    '--test-timeout=120000',
    ...testFiles,
  ];

  try {
    const exitCode = await new Promise((resolveExit, rejectExit) => {
      const child = spawn(process.execPath, nodeArgs, {
        cwd: rootDir,
        stdio: 'inherit',
      });
      child.on('error', rejectExit);
      child.on('close', (code, signal) => {
        if (signal) resolveExit(1);
        else resolveExit(code ?? 1);
      });
    });

    if (exitCode !== 0) {
      console.error(`\n[check-coverage] Test suite failed with exit code ${exitCode}`);
      process.exit(exitCode);
    }

    const lcovText = readFileSync(lcovPath, 'utf-8');
    const filesMap = parseLcov(lcovText, rootDir);
    const checkOverall = !checkOnly;
    const result = evaluateCoverage(filesMap, {
      criticalModules: checkOnly || CRITICAL_MODULES,
      excludedEntrypoints: EXCLUDED_INTERACTIVE_ENTRYPOINTS,
      lineMin: LINE_MIN,
      branchMin: BRANCH_MIN,
      checkOverall,
    });

    console.log(formatTable(result, { checkOverall, lineMin: LINE_MIN, branchMin: BRANCH_MIN }));

    if (!result.ok) {
      console.error('\n[check-coverage] Coverage gate FAILED:');
      for (const v of result.violations) {
        console.error(`  - ${v}`);
      }
      process.exit(1);
    }
    console.log('\n[check-coverage] Coverage gate PASSED.');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  runCli().catch((err) => {
    console.error('[check-coverage] Fatal error:', err);
    process.exit(1);
  });
}
