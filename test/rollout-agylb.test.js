import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

describe('clients/rollout_agylb.py Python unit suite', () => {
  it('passes all rollout queue, validation, SSH stdin, failure, and flock tests', () => {
    const testPath = path.resolve('clients/test_rollout_agylb.py');
    const res = spawnSync(
      'python3',
      ['-B', '-m', 'unittest', testPath, '-v'],
      {
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    assert.equal(res.status, 0, `unittest failed:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.match(combined, /\bOK\b/, 'unittest reported OK');
  });
});
