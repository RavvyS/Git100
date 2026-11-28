import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';

import { DEFAULT_CONFIG } from '../src/config.mjs';
import { createAiTaskRunner, parseStructuredAiPayload, validateSafeEditPath } from '../src/ai-runner.mjs';

test('validateSafeEditPath blocks traversal and sensitive files', () => {
  const root = '/tmp/project';
  assert.throws(() => validateSafeEditPath(root, '../secrets.txt'), /traversal/i);
  assert.throws(() => validateSafeEditPath(root, '.github/workflows/ci.yml'), /Protected path/i);
  assert.throws(() => validateSafeEditPath(root, '.git/config'), /Protected path/i);
  assert.throws(() => validateSafeEditPath(root, '.env'), /Protected path/i);

  const ok = validateSafeEditPath(root, 'src/helper.mjs');
  assert.equal(ok.normalized, 'src/helper.mjs');
});

test('parseStructuredAiPayload handles markdown-fenced JSON cleanly', () => {
  const payload = parseStructuredAiPayload(
    '```json\n{"commitMessage":"feat: add helper","summary":"Added helper","edits":[{"path":"src/a.js","action":"write","content":"export const x = 1;"}]}\n```',
  );
  assert.equal(payload.commitMessage, 'feat: add helper');
  assert.equal(payload.edits.length, 1);
});

test('AI task runner rolls back modified AND new files when testCommand fails', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'git100-ai-'));
  try {
    await mkdir(path.join(tmp, 'roadmap'), { recursive: true });
    await mkdir(path.join(tmp, 'src'), { recursive: true });
    await writeFile(path.join(tmp, 'src', 'existing.js'), 'export const v = 1;\n', 'utf8');
    await writeFile(
      path.join(tmp, 'roadmap', 'backlog.json'),
      JSON.stringify({
        tasks: [
          {
            day: 1,
            id: 'task-001',
            title: 'Update existing and add new file',
            description: 'Test rollback safety',
            files: ['src/existing.js'],
            status: 'pending',
          },
        ],
      }),
      'utf8',
    );

    const runner = createAiTaskRunner({
      patchGenerator: async () => ({
        commitMessage: 'feat: broken attempt',
        summary: 'Broken edit',
        edits: [
          { path: 'src/existing.js', action: 'write', content: 'export const v = BROKEN;\n' },
          { path: 'src/new-file.js', action: 'write', content: 'export const n = 2;\n' },
        ],
      }),
      execImpl: async () => {
        const err = new Error('Command failed');
        err.stderr = 'SyntaxError: Unexpected token';
        throw err;
      },
    });

    const config = {
      ...structuredClone(DEFAULT_CONFIG),
      aiRunner: { ...DEFAULT_CONFIG.aiRunner, enabled: true, testCommand: 'npm test', apiKey: 'test-key' },
    };

    const res = await runner.runNextTask({ config, workspaceDir: tmp, todayKey: '2026-11-28' });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'ci_failed');

    // Original file restored verbatim
    const restored = await readFile(path.join(tmp, 'src', 'existing.js'), 'utf8');
    assert.equal(restored, 'export const v = 1;\n');

    // Newly created file cleanly deleted
    await assert.rejects(() => access(path.join(tmp, 'src', 'new-file.js')));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('AI task runner dry-run verifies testCommand and rolls back cleanly', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'git100-ai-dry-'));
  try {
    await mkdir(path.join(tmp, 'roadmap'), { recursive: true });
    await writeFile(
      path.join(tmp, 'roadmap', 'backlog.json'),
      JSON.stringify({
        tasks: [{ day: 1, id: 'task-001', title: 'Add note', description: 'desc', files: [], status: 'pending' }],
      }),
      'utf8',
    );

    let testRan = false;
    const runner = createAiTaskRunner({
      patchGenerator: async () => ({
        commitMessage: 'feat: add util',
        summary: 'Added util',
        edits: [{ path: 'src/util.js', action: 'write', content: 'export const ok = true;\n' }],
      }),
      execImpl: async () => {
        testRan = true;
        return { stdout: 'ok', stderr: '' };
      },
    });

    const config = {
      ...structuredClone(DEFAULT_CONFIG),
      aiRunner: { ...DEFAULT_CONFIG.aiRunner, enabled: true, testCommand: 'npm test', apiKey: 'test-key' },
    };

    const res = await runner.runNextTask({ config, workspaceDir: tmp, dryRun: true, todayKey: '2026-11-28' });
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.equal(testRan, true);
    await assert.rejects(() => access(path.join(tmp, 'src', 'util.js')));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
