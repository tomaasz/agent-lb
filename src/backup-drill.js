// Automated backup/restore integrity and secret-leak drill (OPS-01).
//
// Runs an isolated round-trip drill in a temporary directory verifying:
// 1. Live config readability (including AES-256-GCM decryption when enabled).
// 2. Redacted backup generation via buildRedactedBackup() with zero secret leaks.
// 3. AES-256-GCM envelope encryption round-trip equality.
// 4. Fail-closed rejection on wrong KEK, missing KEK, and tampered auth tags.

import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { buildRedactedBackup } from './backup-export.js';
import {
  decryptConfigEnvelope,
  encryptConfigEnvelope,
  isEncryptedConfigEnvelope,
} from './config-crypto.js';
import { getConfigPath, loadConfig, writeJsonAtomic } from './config.js';

function collectConfigSecrets(config) {
  const secrets = [];
  const push = (label, value) => {
    if (typeof value === 'string' && value.trim().length >= 8) {
      secrets.push({ label, value: value.trim() });
    }
  };
  if (!config || typeof config !== 'object') return secrets;

  push('proxy.apiKey', config.proxy?.apiKey);
  push('proxy.webAuth.passwordHash', config.proxy?.webAuth?.passwordHash);
  push('proxy.webAuth.smtp.pass', config.proxy?.webAuth?.smtp?.pass);
  push('proxy.smtp.pass', config.proxy?.smtp?.pass);

  for (const [i, k] of (config.proxy?.clientKeys || []).entries()) {
    push(`proxy.clientKeys[${i}].key`, k?.key);
  }
  for (const [i, u] of (config.proxy?.webAuth?.users || []).entries()) {
    push(`proxy.webAuth.users[${i}].passwordHash`, u?.passwordHash);
  }
  for (const [i, acc] of (config.accounts || []).entries()) {
    push(`accounts[${i}].accessToken`, acc?.accessToken);
    push(`accounts[${i}].refreshToken`, acc?.refreshToken);
    push(`accounts[${i}].credential`, acc?.credential);
    push(`accounts[${i}].apiKey`, acc?.apiKey);
  }
  return secrets;
}

/**
 * Runs a non-destructive backup/restore & crypto fail-closed drill.
 * Never prints or returns raw secret values.
 */
export async function runBackupRestoreDrill({ config = null, configPath = null } = {}) {
  const startedAt = new Date().toISOString();
  const checks = [];
  let sourceConfig = config;

  const targetPath = configPath || getConfigPath();
  if (!sourceConfig) {
    const prevEnv = process.env.AGENT_LB_CONFIG;
    if (configPath) process.env.AGENT_LB_CONFIG = configPath;
    try {
      sourceConfig = await loadConfig({ applyProxy: false });
    } catch (err) {
      checks.push({
        id: 'load_config',
        ok: false,
        detail: `${err?.code || 'LOAD_ERROR'}: ${err?.message || 'failed to load config'}`,
      });
      return {
        ok: false,
        startedAt,
        finishedAt: new Date().toISOString(),
        configPath: targetPath,
        checks,
        secretLeaks: 0,
      };
    } finally {
      if (configPath) {
        if (prevEnv === undefined) delete process.env.AGENT_LB_CONFIG;
        else process.env.AGENT_LB_CONFIG = prevEnv;
      }
    }
  }

  if (!sourceConfig) {
    checks.push({
      id: 'load_config',
      ok: false,
      detail: `config file not found at ${targetPath}`,
    });
    return {
      ok: false,
      startedAt,
      finishedAt: new Date().toISOString(),
      configPath: targetPath,
      checks,
      secretLeaks: 0,
    };
  }
  checks.push({
    id: 'load_config',
    ok: true,
    detail: `loaded config (${Array.isArray(sourceConfig.accounts) ? sourceConfig.accounts.length : 0} account(s))`,
  });

  const knownSecrets = collectConfigSecrets(sourceConfig);
  const workDir = await mkdtemp(join(tmpdir(), 'agentlb-backup-drill-'));

  try {
    // Check 2: Redacted backup export contains zero known secrets
    const redactedBackup = buildRedactedBackup({ config: sourceConfig });
    const redactedPath = join(workDir, 'redacted-backup.json');
    await writeJsonAtomic(redactedPath, redactedBackup);
    const redactedText = await readFile(redactedPath, 'utf8');
    const leakedLabels = knownSecrets
      .filter((s) => redactedText.includes(s.value))
      .map((s) => s.label);
    checks.push({
      id: 'redacted_backup_no_secret_leaks',
      ok: leakedLabels.length === 0 && redactedBackup.redacted === true,
      detail: leakedLabels.length === 0
        ? `verified 0 secret leaks across ${knownSecrets.length} secret field(s)`
        : `LEAKED fields: ${leakedLabels.join(', ')}`,
    });

    // Check 3: AES-256-GCM envelope encrypt -> atomic write -> read -> decrypt round-trip
    const testKek = randomBytes(32);
    const wrongKek = randomBytes(32);
    const envelopePath = join(workDir, 'encrypted-config.json');
    try {
      const envelope = encryptConfigEnvelope(sourceConfig, testKek);
      await writeJsonAtomic(envelopePath, envelope);
      const envelopeRaw = await readFile(envelopePath, 'utf8');
      const envelopeParsed = JSON.parse(envelopeRaw);
      const ciphertextLeaks = knownSecrets
        .filter((s) => envelopeRaw.includes(s.value))
        .map((s) => s.label);
      const restored = decryptConfigEnvelope(envelopeParsed, testKek);
      const deepEqual = isDeepStrictEqual(restored, sourceConfig);
      checks.push({
        id: 'envelope_roundtrip_integrity',
        ok: isEncryptedConfigEnvelope(envelopeParsed) && ciphertextLeaks.length === 0 && deepEqual,
        detail: deepEqual && ciphertextLeaks.length === 0
          ? 'AES-256-GCM envelope round-trip matched source config with 0 plaintext secret leaks'
          : `round-trip mismatch (deepEqual=${deepEqual}, ciphertextLeaks=${ciphertextLeaks.length})`,
      });

      // Check 4: Fail-closed on missing key, wrong key, and tampered GCM auth tag
      let missingKeyRejected = false;
      try { decryptConfigEnvelope(envelopeParsed, null); } catch (err) {
        missingKeyRejected = err?.code === 'AGENTLB_CONFIG_DECRYPT_ERROR';
      }

      let wrongKeyRejected = false;
      try { decryptConfigEnvelope(envelopeParsed, wrongKek); } catch (err) {
        wrongKeyRejected = err?.code === 'AGENTLB_CONFIG_DECRYPT_ERROR';
      }

      let tamperedTagRejected = false;
      const tampered = { ...envelopeParsed };
      const tagBytes = Buffer.from(tampered.tag, 'base64');
      tagBytes[0] ^= 0xff;
      tampered.tag = tagBytes.toString('base64');
      try { decryptConfigEnvelope(tampered, testKek); } catch (err) {
        tamperedTagRejected = err?.code === 'AGENTLB_CONFIG_DECRYPT_ERROR';
      }

      checks.push({
        id: 'envelope_fail_closed',
        ok: missingKeyRejected && wrongKeyRejected && tamperedTagRejected,
        detail: `missingKey=${missingKeyRejected}, wrongKey=${wrongKeyRejected}, tamperedTag=${tamperedTagRejected}`,
      });
    } finally {
      testKek.fill(0);
      wrongKek.fill(0);
    }

    const ok = checks.every((c) => c.ok);
    return {
      ok,
      startedAt,
      finishedAt: new Date().toISOString(),
      configPath: targetPath,
      secretsChecked: knownSecrets.length,
      secretLeaks: leakedLabels.length,
      checks,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function runBackupDrillCommand(argv = []) {
  const jsonOutput = argv.includes('--json');
  let configPath = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--config' && argv[i + 1]) {
      configPath = argv[i + 1];
      i += 1;
    }
  }
  const report = await runBackupRestoreDrill({ configPath });
  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`[AgentLB Backup Drill] ${report.ok ? 'PASS' : 'FAIL'} (${report.configPath})`);
    for (const check of report.checks) {
      console.log(`  ${check.ok ? 'OK' : 'FAIL'}  ${check.id}: ${check.detail}`);
    }
  }
  return report.ok ? 0 : 1;
}
