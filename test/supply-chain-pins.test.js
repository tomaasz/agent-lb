import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

function parseExpectedSha256Map(source, label) {
  const blockMatch = source.match(/EXPECTED_SHA256\s*=\s*\{([\s\S]*?)\}/);
  assert.ok(blockMatch, `${label} must define EXPECTED_SHA256 dict`);
  const map = new Map();
  for (const entry of blockMatch[1].matchAll(/['"]([^'"]+)['"]\s*:\s*['"]([0-9a-f]{64})['"]/g)) {
    map.set(entry[1], entry[2]);
  }
  return map;
}

describe('supply-chain pinning contracts (SEC-05)', () => {
  it('docker/Dockerfile pins FROM node:24-alpine to an immutable sha256 digest and disables auto-update', async () => {
    const dockerfile = await readFile('docker/Dockerfile', 'utf8');
    const fromLines = dockerfile
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^FROM\s+/i.test(line));

    assert.ok(fromLines.length > 0, 'docker/Dockerfile must contain at least one FROM instruction');
    for (const line of fromLines) {
      assert.match(
        line,
        /^FROM\s+node:24-alpine@sha256:[0-9a-f]{64}(?:\s+AS\s+\S+)?$/i,
        `Unpinned or unexpected FROM instruction: ${line}`,
      );
    }
    assert.match(
      dockerfile,
      /^ENV\s+AGENT_LB_DISABLE_AUTOUPDATE=1\s*$/m,
      'docker/Dockerfile must set ENV AGENT_LB_DISABLE_AUTOUPDATE=1',
    );
    assert.match(
      dockerfile,
      /rm -rf \/usr\/local\/lib\/node_modules\/npm/,
      'docker/Dockerfile must preserve ADR-001 npm/yarn removal',
    );
  });

  it('all GitHub Actions workflows pin every uses: step to a 40-char commit SHA', async () => {
    const wfDir = '.github/workflows';
    const entries = (await readdir(wfDir)).filter((f) => /\.ya?ml$/i.test(f));
    assert.ok(entries.length >= 2, 'expected ci.yml and security.yml in .github/workflows');

    let usesCount = 0;
    for (const file of entries) {
      const content = await readFile(join(wfDir, file), 'utf8');
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const stripped = lines[i].trim();
        if (!stripped || stripped.startsWith('#')) continue;
        const match = stripped.match(/^(?:-\s*)?uses:\s*([^\s#]+)(?:\s+#.*)?$/);
        if (!match) continue;
        usesCount++;
        const ref = match[1];
        assert.match(
          ref,
          /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_./-]+)?@[0-9a-f]{40}$/,
          `${file}:${i + 1} must pin uses: to a 40-char lowercase hex commit SHA (found: ${ref})`,
        );
        assert.notEqual(
          ref,
          'gitleaks/gitleaks-action@dcedce43c6f43de0b836d1fe38946645c9c638dc',
          `${file}:${i + 1} must use dereferenced commit SHA for gitleaks/gitleaks-action, not annotated tag object`,
        );
      }
    }
    assert.ok(usesCount >= 7, `expected at least 7 pinned uses: references across workflows, found ${usesCount}`);
  });

  it('setup/agylb-setup.sh and setup/agylb-setup.ps1 EXPECTED_SHA256 digests match live clients/*.py raw bytes', async () => {
    const expectedFiles = [
      ['agylb.py', 'clients/agylb.py'],
      ['install_agylb.py', 'clients/install_agylb.py'],
    ];
    const liveDigests = new Map();
    for (const [key, relPath] of expectedFiles) {
      const raw = await readFile(relPath);
      liveDigests.set(key, createHash('sha256').update(raw).digest('hex'));
    }

    for (const scriptPath of ['setup/agylb-setup.sh', 'setup/agylb-setup.ps1']) {
      const rawBuf = await readFile(scriptPath);
      if (scriptPath.endsWith('.ps1')) {
        assert.equal(
          rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf,
          false,
          `${scriptPath} must not have a UTF-8 BOM`,
        );
      }
      const text = rawBuf.toString('utf8');
      const parsed = parseExpectedSha256Map(text, scriptPath);
      assert.equal(parsed.size, liveDigests.size, `${scriptPath} EXPECTED_SHA256 key count mismatch`);
      for (const [key, liveHash] of liveDigests.entries()) {
        assert.equal(
          parsed.get(key),
          liveHash,
          `${scriptPath} EXPECTED_SHA256['${key}'] is out of sync with live clients/ raw bytes`,
        );
      }
      assert.match(text, /hashlib\.sha256\(/, `${scriptPath} must hash raw bytes via hashlib.sha256`);
      assert.match(text, /hmac\.compare_digest\(/, `${scriptPath} must compare digests via hmac.compare_digest`);
    }
  });
});
