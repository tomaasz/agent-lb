import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SELF_REL = 'test/repo-sanitization.test.js';

const SCAN_DIRS = ['src', 'setup', 'clients', 'docker', 'docs', 'test'];
const SCAN_FILES = ['README.md', 'README.pl.md', 'package.json'];

const FORBIDDEN_PATTERNS = [
  { label: 'private domain (gotova.pl)', re: /gotova\.pl/i },
  { label: 'private domain (gotovalues.com)', re: /gotovalues\.com/i },
  { label: 'private host (debian-lite)', re: /debian-lite/i },
  { label: 'private host (debianovh)', re: /debianovh/i },
  { label: 'private tailnet id', re: /tail7319/i },
  { label: 'private tailnet relay ip', re: /\b100\.96\.24\.39\b/ },
  { label: 'personal home path', re: /\/home\/tomaasz\b/i },
  { label: 'personal obsidian vault path', re: /~\/obsidian-vault\b/i },
  { label: 'personal projects path', re: /~\/projekty\//i },
  { label: 'personal email (tomaasz@gmail.com)', re: /tomaasz@gmail\.com/i },
  { label: 'personal email (valenzoai001@gmail.com)', re: /valenzoai001@gmail\.com/i },
  { label: 'private workstation id', re: /\b1dtw2\b/i },
];

function listTrackedFilesOrFallback() {
  const res = spawnSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' });
  if (res.status === 0 && typeof res.stdout === 'string' && res.stdout.length > 0) {
    return res.stdout.split('\0').filter(Boolean);
  }
  const files = [];
  for (const dir of SCAN_DIRS) collectFiles(dir, files);
  for (const f of SCAN_FILES) {
    if (fs.existsSync(path.join(ROOT, f))) files.push(f);
  }
  return files;
}

function collectFiles(relDir, out) {
  const absDir = path.join(ROOT, relDir);
  if (!fs.existsSync(absDir)) return;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name === '__pycache__' || entry.name === 'node_modules') continue;
    const rel = path.posix.join(relDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      collectFiles(rel, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
}

describe('repository sanitization & fail-closed installer contracts (SAN-01..03)', () => {
  it('contains zero hardcoded private domains, hostnames, tailnet IDs, personal emails, or internal .planning/ files', () => {
    const files = listTrackedFilesOrFallback();
    const trackedPlanning = files.filter((rel) => rel === '.planning' || rel.startsWith('.planning/'));
    assert.deepEqual(
      trackedPlanning,
      [],
      `Internal .planning/ artifacts must remain gitignored, not tracked:\n${trackedPlanning.slice(0, 10).join('\n')}`,
    );

    const violations = [];
    for (const rel of files) {
      if (rel === SELF_REL) continue;
      const abs = path.join(ROOT, rel);
      if (!fs.existsSync(abs) || fs.lstatSync(abs).isSymbolicLink()) continue;
      const buf = fs.readFileSync(abs);
      if (buf.includes(0)) continue; // skip binary files
      const text = buf.toString('utf8');
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        for (const { label, re } of FORBIDDEN_PATTERNS) {
          if (re.test(lines[i])) {
            violations.push(`${rel}:${i + 1} (${label})`);
          }
        }
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Private infrastructure references found:\n${violations.join('\n')}`,
    );
  });

  it('keeps docs/ free of raw GoLive runbooks, compressed audit logs, and historical patch dumps', () => {
    const docsFiles = [];
    collectFiles('docs', docsFiles);
    const disallowed = docsFiles.filter(
      (f) =>
        /\/GOLIVE-/.test(f) ||
        f.endsWith('.log.gz') ||
        f.endsWith('.patch') ||
        f.endsWith('junit.xml'),
    );
    assert.deepEqual(
      disallowed,
      [],
      `Unexpected internal operational artifacts in docs/:\n${disallowed.join('\n')}`,
    );
  });

  it('fails closed in every standalone remote setup script when no --url or AGENT_LB_URL is provided', () => {
    const cleanEnv = { ...process.env };
    for (const key of [
      'AGENT_LB_URL',
      'AGENTLB_URL',
      'CODEXLB_URL',
      'CLAUDE_LB_URL',
      'AGENT_LB_API_KEY',
      'AGENTLB_API_KEY',
      'CODEX_LB_API_KEY',
      'OPENAI_API_KEY',
    ]) {
      delete cleanEnv[key];
    }

    const invocations = [
      ['bash', ['setup/claw-setup.sh', '--key', 'tc-dummy']],
      ['bash', ['setup/jcode-setup.sh', '--key', 'tc-dummy']],
      ['bash', ['setup/hermes-setup.sh', '--key', 'tc-dummy']],
      ['bash', ['setup/orca-setup.sh', '--key', 'tc-dummy']],
      ['bash', ['setup/t3code-setup.sh', '--key', 'tc-dummy']],
      ['bash', ['setup/opencode-setup.sh', '--key', 'tc-dummy']],
      ['bash', ['setup/agylb-setup.sh']],
      ['bash', ['setup/agy-setup.sh', '--key', 'tc-dummy']],
      [process.execPath, ['setup/codexlb-setup.js', '--key', 'tc-dummy']],
      ['bash', ['setup/codexlb-setup.sh', '--key', 'tc-dummy']],
    ];

    for (const [cmd, args] of invocations) {
      const res = spawnSync(cmd, args, {
        cwd: ROOT,
        env: cleanEnv,
        encoding: 'utf8',
        timeout: 10000,
      });
      assert.notEqual(
        res.status,
        0,
        `${args[0]} must exit non-zero without --url/AGENT_LB_URL`,
      );
      assert.match(
        res.stderr || '',
        /AGENT_LB_URL|--url/i,
        `${args[0]} must print an actionable URL error`,
      );
    }

    // Exercise pure-bash codexlb-setup.sh fallback (no sibling codexlb-setup.js delegation)
    const pureBash = spawnSync('bash', ['-s', '--', '--key', 'tc-dummy'], {
      cwd: ROOT,
      env: cleanEnv,
      input: fs.readFileSync(path.join(ROOT, 'setup/codexlb-setup.sh'), 'utf8'),
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.notEqual(pureBash.status, 0, 'pure-bash codexlb-setup.sh must exit non-zero without URL');
    assert.match(pureBash.stderr || '', /AGENT_LB_URL|--url/i, 'pure-bash codexlb-setup.sh must explain missing URL');
  });
});
