import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const EXPECTED_SEMGREP_RULES = [
  // Existing JS subprocess rules
  'setup-network-check-no-shell',
  'no-child-process-exec-sync',
  'no-child-process-exec-import',
  'no-child-process-namespace-exec',
  'no-shell-true-subprocess',
  // Expanded Phase 5 JS rules
  'no-dynamic-code-eval',
  'no-unsafe-dom-html-sinks',
  'no-localstorage-secret-keys',
  'no-hardcoded-tls-verify-disable',
  'no-weak-crypto-hash',
  // Expanded Phase 5 Python rules
  'py-no-subprocess-shell-true',
  'py-no-os-system-popen',
  'py-no-eval-exec-pickle',
  // Expanded Phase 5 Bash rules
  'sh-no-eval',
  'sh-no-chmod-world-writable',
];

const NEW_SEMGREP_RULES = EXPECTED_SEMGREP_RULES.slice(5);

function assertAllUsesPinnedToSha(workflowText, label) {
  const lines = workflowText.split(/\r?\n/);
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const stripped = lines[i].trim();
    if (!stripped || stripped.startsWith('#')) continue;
    const match = stripped.match(/^(?:-\s*)?uses:\s*([^\s#]+)(?:\s+#.*)?$/);
    if (!match) continue;
    count++;
    assert.match(
      match[1],
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_./-]+)?@[0-9a-f]{40}$/,
      `${label}:${i + 1} must pin uses: to a 40-char commit SHA (found: ${match[1]})`,
    );
  }
  assert.ok(count > 0, `${label} must contain at least one uses: step`);
}

function resolveSemgrepRunner() {
  try {
    execFileSync('semgrep', ['--version'], { stdio: 'ignore', timeout: 10_000 });
    return { cmd: 'semgrep', prefix: [] };
  } catch {
    // Fall back to uvx when semgrep is not globally installed
  }
  try {
    execFileSync('uvx', ['--version'], { stdio: 'ignore', timeout: 10_000 });
    return { cmd: 'uvx', prefix: ['--from', 'semgrep==1.182.1', 'semgrep'] };
  } catch {
    return null;
  }
}

describe('ci-static-gates (QUAL-02)', () => {
  it('ci.yml wires blocking Node 24 coverage gate, pinned shellcheck/ruff, Python unittest, and 40-char SHA pins', async () => {
    const ci = await readFile('.github/workflows/ci.yml', 'utf8');

    assertAllUsesPinnedToSha(ci, '.github/workflows/ci.yml');
    assert.match(ci, /if:\s*matrix\.node\s*==\s*24/, 'ci.yml must gate coverage run on matrix.node == 24');
    assert.match(ci, /run:\s*npm run test:coverage/, 'ci.yml must run blocking npm run test:coverage');
    assert.match(ci, /if:\s*matrix\.node\s*!=\s*24/, 'ci.yml must preserve matrix.node != 24 test step');
    assert.match(ci, /run:\s*npm test/, 'ci.yml must run npm test on non-24 Node matrix legs');
    assert.match(ci, /^\s*static-checks:\s*$/m, 'ci.yml must define a blocking static-checks job');
    assert.match(
      ci,
      /pipx run --spec shellcheck-py==0\.11\.0\.1 shellcheck -S warning setup\/\*\.sh/,
      'ci.yml must run pinned shellcheck-py==0.11.0.1 over setup/*.sh',
    );
    assert.match(
      ci,
      /pipx run --spec ruff==0\.17\.6 ruff check clients\/\*\.py/,
      'ci.yml must run pinned ruff==0.17.6 over clients/*.py',
    );
    assert.match(
      ci,
      /python3 -m unittest discover -s clients -p 'test_\*\.py' -v/,
      'ci.yml must run Python unittest suite in clients/',
    );
  });

  it('security.yml wires expanded pinned Semgrep scan across src setup clients with --timeout 2 and 40-char SHA pins', async () => {
    const security = await readFile('.github/workflows/security.yml', 'utf8');

    assertAllUsesPinnedToSha(security, '.github/workflows/security.yml');
    assert.match(
      security,
      /pipx run --spec semgrep==1\.182\.1 semgrep scan --config security\/semgrep\.yml --metrics off --error --timeout 2 src setup clients/,
      'security.yml must scan src setup clients with pinned semgrep==1.182.1 and --timeout 2',
    );
  });

  it('security/semgrep.yml defines all 15 expected JS, Python, and Bash security rules', async () => {
    const semgrepYml = await readFile('security/semgrep.yml', 'utf8');
    const ruleIds = Array.from(semgrepYml.matchAll(/^\s*-\s*id:\s*([a-z0-9-]+)\s*$/gm), (m) => m[1]);

    for (const id of EXPECTED_SEMGREP_RULES) {
      assert.ok(ruleIds.includes(id), `security/semgrep.yml must define rule '${id}'`);
    }
    assert.equal(ruleIds.length, EXPECTED_SEMGREP_RULES.length, 'security/semgrep.yml rule count mismatch');
    assert.match(
      semgrepYml,
      /id:\s*sh-no-chmod-world-writable[\s\S]*?pattern-regex:\s*'\(\?m\)/,
      'sh-no-chmod-world-writable must use multiline (?m) anchor',
    );
  });

  it('Semgrep negative fixtures trigger every newly added JS, Python, and Bash rule with zero false positives on safe controls', async (t) => {
    const runner = resolveSemgrepRunner();
    if (!runner) {
      if (process.env.REQUIRE_SEMGREP_TESTS === '1') {
        assert.fail('REQUIRE_SEMGREP_TESTS=1 is set, but neither semgrep nor uvx is available on PATH');
      }
      t.skip('semgrep/uvx not available on host');
      return;
    }

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agentlb-semgrep-neg-'));
    try {
      await writeFile(
        path.join(tmpDir, 'bad.js'),
        [
          "import crypto from 'node:crypto';",
          "eval('1 + 1');",
          "document.write('<p>unsafe</p>');",
          "localStorage.setItem('AgentLB_API_Key', 'demo');",
          'export const tls = { rejectUnauthorized: false };',
          "export const digest = crypto.createHash('md5').update('x').digest('hex');",
          '',
        ].join('\n'),
        'utf8',
      );
      await writeFile(
        path.join(tmpDir, 'good.js'),
        [
          "import crypto from 'node:crypto';",
          "localStorage.setItem('agentlb-theme', 'dark');",
          "export const digest = crypto.createHash('sha256').update('x').digest('hex');",
          '',
        ].join('\n'),
        'utf8',
      );
      await writeFile(
        path.join(tmpDir, 'bad.py'),
        [
          'import os',
          'import pickle',
          'import subprocess',
          '',
          "subprocess.run(['ls'], shell=True, check=False)",
          "os.system('id')",
          "pickle.loads(b'payload')",
          '',
        ].join('\n'),
        'utf8',
      );
      await writeFile(
        path.join(tmpDir, 'bad.sh'),
        [
          '#!/usr/bin/env bash',
          'eval "$user_cmd"',
          'chmod 777 /tmp/example',
          '',
        ].join('\n'),
        'utf8',
      );
      await writeFile(
        path.join(tmpDir, 'good.sh'),
        [
          '#!/usr/bin/env bash',
          '# chmod 777 /tmp/comment-only',
          'chmod 600 /tmp/private-file',
          '',
        ].join('\n'),
        'utf8',
      );

      const args = [
        ...runner.prefix,
        'scan',
        '--config',
        path.resolve('security/semgrep.yml'),
        '--json',
        '--metrics',
        'off',
        '--timeout',
        '5',
        tmpDir,
      ];

      let stdout = '';
      try {
        stdout = execFileSync(runner.cmd, args, {
          encoding: 'utf8',
          maxBuffer: 10 * 1024 * 1024,
          timeout: 60_000,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        if (err && typeof err.stdout === 'string' && err.stdout.trim().startsWith('{')) {
          stdout = err.stdout;
        } else {
          throw err;
        }
      }

      const report = JSON.parse(stdout);
      assert.deepEqual(report.errors || [], [], `Semgrep reported scan errors: ${JSON.stringify(report.errors)}`);

      const matchedRuleIds = new Set(
        (report.results || []).map((finding) => String(finding.check_id || '').split('.').pop()),
      );
      for (const ruleId of NEW_SEMGREP_RULES) {
        assert.ok(
          matchedRuleIds.has(ruleId),
          `Expected Semgrep rule '${ruleId}' to match synthetic negative fixture; matched: ${[...matchedRuleIds].join(', ')}`,
        );
      }

      const falsePositives = (report.results || []).filter((finding) => {
        const file = path.basename(String(finding.path || ''));
        return file === 'good.js' || file === 'good.sh';
      });
      assert.deepEqual(
        falsePositives,
        [],
        `Unexpected Semgrep false positives on safe control fixtures: ${JSON.stringify(falsePositives)}`,
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
