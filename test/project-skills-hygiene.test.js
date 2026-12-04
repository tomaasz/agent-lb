import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { access, readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const AGENTS_SKILLS_DIR = join(ROOT_DIR, '.agents', 'skills', 'project');
const CLAUDE_SKILLS_DIR = join(ROOT_DIR, '.claude', 'skills', 'project');

const EXPECTED_SKILLS = [
  'agentlb-auth-and-edge-security',
  'agentlb-config-and-runtime-invariants',
  'agentlb-agy-storage-and-routing',
  'agentlb-architecture-and-boundaries',
];

const EXPECTED_SKILL_FILES = EXPECTED_SKILLS.map((name) => `${name}/SKILL.md`);

const REQUIRED_INVARIANT_MARKERS = [
  'trustLoopback',
  'HttpOnly',
  'scrypt',
  'POST /agent-lb/api/keys/reveal',
  'acquireConfigLock',
  'validateConfigCandidate',
  'GeneralizedTime',
  'AES-256-GCM',
  'AGYBRIDGE_TOKEN',
  'googleapis.com',
  'execFile',
  'EXPECTED_SHA256',
  'withFileTransaction',
  'test/trusted-proxies.test.js',
  'test/config-reliability.test.js',
  'test/mitm-x509.test.js',
  'test/tool-upstream-mitm-coverage.test.js',
];

const PRIVATE_TAILNET_IPV4_RE = /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/;
const PRIVATE_TAILNET_IPV6_RE = /\bfd7a:115c:a1e0:[0-9a-f:]+\b/i;

async function collectRelativeFiles(baseDir, currentDir = baseDir) {
  const entries = await readdir(currentDir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectRelativeFiles(baseDir, fullPath)));
    } else if (entry.isFile()) {
      files.push(relative(baseDir, fullPath).split('\\').join('/'));
    }
  }
  return files.sort();
}

function parseFrontmatter(markdown, relPath) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  assert.ok(match, `${relPath} must start with YAML frontmatter (--- ... ---)`);

  const fields = {};
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const colonIdx = line.indexOf(':');
    assert.ok(colonIdx > 0, `${relPath} frontmatter line must be key: value (${line})`);
    const key = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();
    fields[key] = value;
  }
  return fields;
}

describe('project-skills-hygiene', () => {
  it('mirrors .agents/skills/project and .claude/skills/project byte-for-byte', async () => {
    const agentsFiles = await collectRelativeFiles(AGENTS_SKILLS_DIR);
    const claudeFiles = await collectRelativeFiles(CLAUDE_SKILLS_DIR);

    assert.ok(agentsFiles.length > 0, '.agents/skills/project must not be empty');
    assert.deepEqual(
      agentsFiles,
      claudeFiles,
      '.agents/skills/project and .claude/skills/project must contain identical relative file lists',
    );

    assert.ok(agentsFiles.includes('README.md'), 'project skills root must retain README.md');
    for (const expectedSkillFile of EXPECTED_SKILL_FILES) {
      assert.ok(
        agentsFiles.includes(expectedSkillFile),
        `missing required project skill ${expectedSkillFile}`,
      );
    }

    for (const relPath of agentsFiles) {
      const agentsBuf = await readFile(join(AGENTS_SKILLS_DIR, relPath));
      const claudeBuf = await readFile(join(CLAUDE_SKILLS_DIR, relPath));
      assert.equal(
        Buffer.compare(agentsBuf, claudeBuf),
        0,
        `${relPath} must be byte-for-byte identical between .agents/skills/project and .claude/skills/project`,
      );
    }
  });

  it('enforces valid frontmatter, conciseness, zero leaked secrets/emails, and v2.2 invariant coverage', async () => {
    const allContents = [];

    for (const skillName of EXPECTED_SKILLS) {
      const relPath = `${skillName}/SKILL.md`;
      const content = await readFile(join(AGENTS_SKILLS_DIR, relPath), 'utf8');
      allContents.push(content);

      const frontmatter = parseFrontmatter(content, relPath);
      assert.equal(
        frontmatter.name,
        skillName,
        `${relPath} frontmatter name must match directory name ${skillName}`,
      );
      assert.ok(
        typeof frontmatter.description === 'string' &&
          frontmatter.description.length > 0 &&
          !frontmatter.description.startsWith('|') &&
          !frontmatter.description.startsWith('>'),
        `${relPath} frontmatter description must be a non-empty single-line string`,
      );

      const wordCount = content.trim().split(/\s+/).filter(Boolean).length;
      assert.ok(
        wordCount < 1000,
        `${relPath} must stay concise (< 1000 words, got ${wordCount})`,
      );

      assert.doesNotMatch(
        content,
        /@gmail\.com/i,
        `${relPath} must not contain personal Gmail addresses`,
      );
      assert.doesNotMatch(
        content,
        PRIVATE_TAILNET_IPV4_RE,
        `${relPath} must not contain private Tailnet IPv4 addresses`,
      );
      assert.doesNotMatch(
        content,
        PRIVATE_TAILNET_IPV6_RE,
        `${relPath} must not contain private Tailnet IPv6 addresses`,
      );
      assert.doesNotMatch(
        content,
        /\b(?:sk-ant-[A-Za-z0-9_-]{10,}|tc-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,})\b/,
        `${relPath} must not contain hardcoded secrets or API keys`,
      );
    }

    const combined = allContents.join('\n');
    for (const marker of REQUIRED_INVARIANT_MARKERS) {
      assert.ok(
        combined.includes(marker),
        `codified project skills must cover required invariant marker: ${marker}`,
      );
    }
  });

  it('keeps stale root working notes findings.md and task_plan.md permanently removed', async () => {
    for (const staleFile of ['findings.md', 'task_plan.md']) {
      await assert.rejects(
        () => access(join(ROOT_DIR, staleFile)),
        (err) => err && err.code === 'ENOENT',
        `stale root working note ${staleFile} must not exist at repository root`,
      );
    }
  });
});
