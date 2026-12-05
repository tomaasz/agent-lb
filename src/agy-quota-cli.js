import { execFile } from 'node:child_process';
import { rmSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { resolveAgyCommand, TOKEN_PATH } from './agy-accounts.js';
import { AGY_GEMINI_QUOTA_IDS } from './agy-diagnostics.js';

const execFileAsync = promisify(execFile);

function parseGeminiQuota(stdout) {
  const output = JSON.parse(stdout);
  const command = output?.command;
  if (output?.status !== 'SUCCESS' || command?.name !== 'usage' || !Array.isArray(command.data?.groups)) return [];

  const quota = new Map();
  for (const group of command.data.groups) {
    if (!Array.isArray(group?.buckets)) continue;
    for (const bucket of group.buckets) {
      const id = bucket?.id;
      const remainingFraction = bucket?.remaining_fraction;
      if (!AGY_GEMINI_QUOTA_IDS.includes(id) || !Number.isFinite(remainingFraction) || remainingFraction < 0 || remainingFraction > 1) continue;
      const reset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
      quota.set(id, {
        id,
        displayName: id === 'gemini-5h' ? 'Five Hour Limit Remaining' : 'Weekly Limit Remaining',
        remainingFraction,
        resetAt: reset > 0 ? reset : null,
      });
    }
  }
  return [...quota.values()];
}

export function createAgyQuotaCliReader(config) {
  const configured = resolveAgyCommand(config);
  const command = /[\\/]/.test(configured) ? resolve(configured) : configured;
  return async token => {
    const home = await mkdtemp(join(tmpdir(), 'agentlb-agy-quota-'));
    let child;
    const cleanupOnExit = () => {
      child?.kill('SIGKILL');
      try { rmSync(home, { recursive: true, force: true }); } catch { /* Exit cannot retry cleanup. */ }
    };
    process.once('exit', cleanupOnExit);
    try {
      const tokenPath = join(home, ...TOKEN_PATH);
      await mkdir(dirname(tokenPath), { recursive: true, mode: 0o700 });
      await writeFile(tokenPath, JSON.stringify(token), { mode: 0o600, flag: 'wx' });
      const running = execFileAsync(command, ['usage', '--json'], {
        cwd: home,
        env: { HOME: home, PATH: process.env.PATH, LANG: 'C.UTF-8' },
        timeout: 8_000,
        killSignal: 'SIGKILL',
        maxBuffer: 256 * 1024,
      });
      child = running.child;
      const { stdout } = await running;
      return parseGeminiQuota(stdout);
    } finally {
      child = null;
      await rm(home, { recursive: true, force: true });
      process.removeListener('exit', cleanupOnExit);
    }
  };
}
