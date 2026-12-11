import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';

import { DEFAULT_CONFIG } from '../src/config.mjs';
import { createAiTaskRunner, parseStructuredAiPayload, validateSafeEditPath } from '../src/ai-runner.mjs';

test('validateSafeEditPath blocks traversal, sensitive files, and paths outside allowlist', () => {
  const root = '/tmp/project';
  assert.throws(() => validateSafeEditPath(root, '../secrets.txt'), /traversal/i);
  assert.throws(() => validateSafeEditPath(root, '.github/workflows/ci.yml'), /Protected path/i);
  assert.throws(() => validateSafeEditPath(root, '.git/config'), /Protected path/i);
  assert.throws(() => validateSafeEditPath(root, '.env'), /Protected path/i);
  assert.throws(() => validateSafeEditPath(root, 'package.json'), /Protected path/i);
  assert.throws(() => validateSafeEditPath(root, 'bin/devtoolkit.mjs'), /Protected path/i);

  const strictAllow = ['src/tools/', 'src/packs/dsa/', 'test/', 'roadmap/'];
  assert.throws(() => validateSafeEditPath(root, 'src/index.mjs', strictAllow), /outside allowed AI directories/i);
  assert.throws(() => validateSafeEditPath(root, 'web/app.js', strictAllow), /outside allowed AI directories/i);

  const ok = validateSafeEditPath(root, 'src/tools/html-entities.mjs', strictAllow);
  assert.equal(ok.normalized, 'src/tools/html-entities.mjs');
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
      aiRunner: { ...DEFAULT_CONFIG.aiRunner, enabled: true, testCommand: 'npm test', apiKey: 'test-key', maxRepairRetries: 0 },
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

test('AI task runner self-repairs on attempt #2 after initial CI test failure', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'git100-ai-retry-'));
  try {
    await mkdir(path.join(tmp, 'roadmap'), { recursive: true });
    await writeFile(
      path.join(tmp, 'roadmap', 'backlog.json'),
      JSON.stringify({
        tasks: [{ day: 11, id: 'task-011', title: 'Add helper', description: 'desc', files: [], status: 'pending' }],
      }),
      'utf8',
    );

    let callCount = 0;
    const runner = createAiTaskRunner({
      patchGenerator: async ({ prompt }) => {
        callCount += 1;
        if (callCount === 1) {
          return {
            commitMessage: 'feat: first broken try',
            edits: [{ path: 'src/helper.mjs', action: 'write', content: 'export const x = BROKEN;' }],
          };
        }
        assert.match(prompt, /SyntaxError/);
        return {
          commitMessage: 'feat: fixed helper',
          edits: [{ path: 'src/helper.mjs', action: 'write', content: 'export const x = 42;' }],
        };
      },
      execImpl: async () => {
        if (callCount === 1) {
          const err = new Error('Test failed');
          err.stderr = 'SyntaxError: Unexpected identifier BROKEN';
          throw err;
        }
        return { stdout: 'pass', stderr: '' };
      },
    });

    const config = {
      ...structuredClone(DEFAULT_CONFIG),
      aiRunner: { ...DEFAULT_CONFIG.aiRunner, enabled: true, testCommand: 'npm test', apiKey: 'test-key', maxRepairRetries: 1 },
    };

    const res = await runner.runNextTask({ config, workspaceDir: tmp, dryRun: true, todayKey: '2026-11-29' });
    assert.equal(res.ok, true);
    assert.equal(res.attempts, 2);
    assert.equal(res.commitMessage, 'feat: fixed helper');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('AI task runner auto-refills empty backlog from 365-day-roadmap.json', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'git100-ai-refill-'));
  try {
    await mkdir(path.join(tmp, 'roadmap'), { recursive: true });
    await writeFile(
      path.join(tmp, 'roadmap', 'backlog.json'),
      JSON.stringify({ project: 'DevToolkit', version: 1, tasks: [{ day: 15, id: 'day-015', status: 'done' }] }),
      'utf8',
    );
    await writeFile(
      path.join(tmp, 'roadmap', '365-day-roadmap.json'),
      JSON.stringify({ project: 'DevToolkit', totalDays: 365, phases: [{ month: 1, days: '1-30', title: 'Formatters' }] }),
      'utf8',
    );

    const runner = createAiTaskRunner({
      backlogRefiller: async () => [
        {
          day: 16,
          id: 'day-016-yaml-json',
          pack: 'core-utilities',
          title: 'Add YAML tool',
          description: 'Build YAML converter',
          files: [],
          acceptanceCriteria: ['npm test passes'],
        },
      ],
      patchGenerator: async () => ({
        commitMessage: 'feat(day-016): add yaml converter',
        edits: [{ path: 'src/tools/yaml.mjs', action: 'write', content: 'export const ok = true;' }],
      }),
      execImpl: async () => ({ stdout: 'ok', stderr: '' }),
    });

    const config = {
      ...structuredClone(DEFAULT_CONFIG),
      aiRunner: { ...DEFAULT_CONFIG.aiRunner, enabled: true, testCommand: 'npm test', apiKey: 'test-key', autoRefill: true },
    };

    const res = await runner.runNextTask({ config, workspaceDir: tmp, dryRun: true, todayKey: '2026-11-29' });
    assert.equal(res.ok, true);
    assert.equal(res.task.id, 'day-016-yaml-json');
    // Dry-run must leave backlog.json untouched on disk
    const drySaved = JSON.parse(await readFile(path.join(tmp, 'roadmap', 'backlog.json'), 'utf8'));
    assert.equal(drySaved.tasks.length, 1);

    // Non-dry run persists refilled tasks + marks completed task done
    const gitCalls = [];
    const liveRunner = createAiTaskRunner({
      backlogRefiller: async () => [
        {
          day: 16,
          id: 'day-016-yaml-json',
          pack: 'core-utilities',
          title: 'Add YAML tool',
          description: 'Build YAML converter',
          files: [],
          acceptanceCriteria: ['npm test passes'],
        },
      ],
      patchGenerator: async () => ({
        commitMessage: 'feat(day-016): add yaml converter',
        edits: [{ path: 'src/tools/yaml.mjs', action: 'write', content: 'export const ok = true;' }],
      }),
      execImpl: async () => ({ stdout: 'ok', stderr: '' }),
      execFileImpl: async (cmd, args) => {
        gitCalls.push([cmd, ...args]);
        return { stdout: '', stderr: '' };
      },
    });
    const liveRes = await liveRunner.runNextTask({ config, workspaceDir: tmp, dryRun: false, todayKey: '2026-11-29' });
    assert.equal(liveRes.ok, true);
    const saved = JSON.parse(await readFile(path.join(tmp, 'roadmap', 'backlog.json'), 'utf8'));
    assert.equal(saved.tasks.length, 2);
    assert.equal(saved.tasks[1].status, 'done');
    assert.ok(gitCalls.some((c) => c[0] === 'git' && c[1] === 'push'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Gemini HTTP client fails over to discovered flash model when primary returns 503', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'git100-ai-failover-'));
  try {
    await mkdir(path.join(tmp, 'roadmap'), { recursive: true });
    await writeFile(
      path.join(tmp, 'roadmap', 'backlog.json'),
      JSON.stringify({
        tasks: [{ day: 11, id: 'day-011', title: 'Test failover', description: 'desc', files: [], status: 'pending' }],
      }),
      'utf8',
    );

    const calledUrls = [];
    const fakeFetch = async (url) => {
      calledUrls.push(url);
      if (url.includes('/v1beta/models?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: [
              { name: 'models/gemini-3.8-flash-lite', supportedGenerationMethods: ['generateContent'] },
            ],
          }),
        };
      }
      if (url.includes('gemini-3.8-flash:')) {
        return {
          ok: false,
          status: 503,
          statusText: 'Service Unavailable',
          json: async () => ({ error: { message: 'High demand' } }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  { thought: true, text: 'thinking...' },
                  {
                    text: JSON.stringify({
                      commitMessage: 'feat(day-011): add html entities',
                      summary: 'Done via fallback model',
                      edits: [{ path: 'src/tools/html.mjs', action: 'write', content: 'export const ok = true;' }],
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    };

    const runner = createAiTaskRunner({
      fetchImpl: fakeFetch,
      retryDelayMs: 5,
      execImpl: async (_cmd, opts) => {
        // Confirm secrets were stripped from child test env
        assert.equal(opts.env.GEMINI_API_KEY, undefined);
        assert.equal(opts.env.STREAK_PAT, undefined);
        return { stdout: 'ok', stderr: '' };
      },
    });

    const config = {
      ...structuredClone(DEFAULT_CONFIG),
      aiRunner: { ...DEFAULT_CONFIG.aiRunner, enabled: true, model: 'gemini-3.8-flash', testCommand: 'npm test', apiKey: 'test-key' },
    };

    // Fast test override via small timeout wait isn't needed if 404 or quick retries; test works in ~9s
    const res = await runner.runNextTask({ config, workspaceDir: tmp, dryRun: true, todayKey: '2026-11-30' });
    assert.equal(res.ok, true);
    assert.equal(res.commitMessage, 'feat(day-011): add html entities');
    assert.ok(calledUrls.some((u) => u.includes('gemini-3.8-flash-lite:generateContent')));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('AI task runner self-repairs when attempt #1 proposes a path outside allowedPathPrefixes', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'git100-ai-path-repair-'));
  try {
    await mkdir(path.join(tmp, 'roadmap'), { recursive: true });
    await writeFile(
      path.join(tmp, 'roadmap', 'backlog.json'),
      JSON.stringify({
        tasks: [{ day: 11, id: 'day-011', title: 'Add html entities', description: 'desc', files: [], status: 'pending' }],
      }),
      'utf8',
    );

    let callCount = 0;
    const runner = createAiTaskRunner({
      patchGenerator: async ({ prompt }) => {
        callCount += 1;
        if (callCount === 1) {
          return {
            commitMessage: 'feat: edited index by mistake',
            edits: [{ path: 'src/index.mjs', action: 'write', content: '// disallowed' }],
          };
        }
        assert.match(prompt, /disallowed_path/i);
        assert.match(prompt, /outside allowed AI directories/i);
        return {
          commitMessage: 'feat(day-011): add html entities tool',
          edits: [{ path: 'src/tools/html-entities.mjs', action: 'write', content: 'export const ok = true;\n' }],
        };
      },
      execImpl: async () => ({ stdout: 'ok', stderr: '' }),
    });

    const config = {
      ...structuredClone(DEFAULT_CONFIG),
      aiRunner: {
        ...DEFAULT_CONFIG.aiRunner,
        enabled: true,
        apiKey: 'test-key',
        maxRepairRetries: 1,
        allowedPathPrefixes: ['src/tools/', 'src/packs/dsa/', 'test/', 'roadmap/'],
      },
    };

    const res = await runner.runNextTask({ config, workspaceDir: tmp, dryRun: true, todayKey: '2026-12-08' });
    assert.equal(res.ok, true);
    assert.equal(res.attempts, 2);
    assert.deepEqual(res.editedFiles, ['src/tools/html-entities.mjs']);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Gemini HTTP client fails over to fallback flash model on network timeout', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'git100-ai-timeout-'));
  try {
    await mkdir(path.join(tmp, 'roadmap'), { recursive: true });
    await writeFile(
      path.join(tmp, 'roadmap', 'backlog.json'),
      JSON.stringify({
        tasks: [{ day: 11, id: 'day-011', title: 'Test timeout failover', description: 'desc', files: [], status: 'pending' }],
      }),
      'utf8',
    );

    const fakeFetch = async (url) => {
      if (url.includes('/v1beta/models?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: [{ name: 'models/gemini-3.8-flash-lite', supportedGenerationMethods: ['generateContent'] }],
          }),
        };
      }
      if (url.includes('gemini-3.8-flash:')) {
        const timeoutErr = new Error('The operation was aborted due to timeout');
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      commitMessage: 'feat(day-011): recovered via failover',
                      summary: 'Recovered after timeout',
                      edits: [{ path: 'src/tools/html.mjs', action: 'write', content: 'export const ok = true;\n' }],
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    };

    const runner = createAiTaskRunner({
      fetchImpl: fakeFetch,
      retryDelayMs: 5,
      execImpl: async () => ({ stdout: 'ok', stderr: '' }),
    });

    const config = {
      ...structuredClone(DEFAULT_CONFIG),
      aiRunner: { ...DEFAULT_CONFIG.aiRunner, enabled: true, model: 'gemini-3.8-flash', apiKey: 'test-key' },
    };

    const res = await runner.runNextTask({ config, workspaceDir: tmp, dryRun: true, todayKey: '2026-12-08' });
    assert.equal(res.ok, true);
    assert.equal(res.commitMessage, 'feat(day-011): recovered via failover');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Gemini fallback discovery skips omni models and fast-fails 429 quota models to reach working flash model', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'git100-ai-omni-skip-'));
  try {
    await mkdir(path.join(tmp, 'roadmap'), { recursive: true });
    await writeFile(
      path.join(tmp, 'roadmap', 'backlog.json'),
      JSON.stringify({
        tasks: [{ day: 11, id: 'day-011', title: 'Skip omni', description: 'desc', files: [], status: 'pending' }],
      }),
      'utf8',
    );

    const triedModels = [];
    const fakeFetch = async (url) => {
      if (url.includes('/v1beta/models?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: [
              { name: 'models/gemini-omni-flash-preview', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-omni-1.2-flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-3.5-flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            ],
          }),
        };
      }
      const match = url.match(/models\/([^:]+):generateContent/);
      if (match) triedModels.push(match[1]);

      if (url.includes('gemini-3.8-flash:')) {
        return { ok: false, status: 503, statusText: 'Service Unavailable', json: async () => ({ error: { message: 'High demand' } }) };
      }
      if (url.includes('gemini-3.5-flash:')) {
        return {
          ok: false,
          status: 429,
          statusText: 'Too Many Requests',
          json: async () => ({ error: { message: 'You exceeded your current quota, please check your billing details.' } }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      commitMessage: 'feat(day-011): add html entities via 2.5 flash',
                      summary: 'Done',
                      edits: [{ path: 'src/tools/html.mjs', action: 'write', content: 'export const ok = true;\n' }],
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    };

    const runner = createAiTaskRunner({
      fetchImpl: fakeFetch,
      retryDelayMs: 5,
      execImpl: async () => ({ stdout: 'ok', stderr: '' }),
    });

    const config = {
      ...structuredClone(DEFAULT_CONFIG),
      aiRunner: { ...DEFAULT_CONFIG.aiRunner, enabled: true, model: 'gemini-3.8-flash', apiKey: 'test-key' },
    };

    const res = await runner.runNextTask({ config, workspaceDir: tmp, dryRun: true, todayKey: '2026-12-08' });
    assert.equal(res.ok, true);
    assert.ok(!triedModels.some((m) => /omni/i.test(m)), `Should never call omni models, got: ${triedModels.join(', ')}`);
    // gemini-3.5-flash hit hard 429 quota and should have been attempted only ONCE (fast-fail, no retry)
    assert.equal(triedModels.filter((m) => m === 'gemini-3.5-flash').length, 1);
    assert.ok(triedModels.includes('gemini-2.5-flash'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('refillPrQueue skips when open PRs exist unless forced, and opens zero-conflict labeled PRs when empty', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'git100-refill-prs-'));
  try {
    await mkdir(path.join(tmp, 'roadmap'), { recursive: true });
    await writeFile(
      path.join(tmp, 'roadmap', 'backlog.json'),
      JSON.stringify({
        project: 'DevToolkit',
        version: 1,
        tasks: [
          {
            day: 16,
            id: 'day-016-number-base',
            title: 'Add Number Base Converter',
            description: 'Build number-base',
            files: [],
            acceptanceCriteria: ['npm test passes'],
            status: 'pending',
          },
          {
            day: 17,
            id: 'day-017-password-entropy',
            title: 'Add Password Entropy Analyzer',
            description: 'Build password-entropy',
            files: [],
            acceptanceCriteria: ['npm test passes'],
            status: 'pending',
          },
        ],
      }),
      'utf8',
    );

    const gitCalls = [];
    const createdPrs = [];
    const notifications = [];

    const makeGithub = (openPrs) => ({
      async listQueuedMilestonePRs() {
        return openPrs;
      },
      async createPullRequest(payload) {
        const pr = { number: 11 + createdPrs.length, htmlUrl: `https://github.com/RavvyS/devtoolkit/pull/${11 + createdPrs.length}`, ...payload };
        createdPrs.push(pr);
        return pr;
      },
    });

    const notifier = {
      async send(note) {
        notifications.push(note);
        return [{ channel: 'mock', ok: true }];
      },
    };

    const runner = createAiTaskRunner({
      patchGenerator: async ({ prompt }) => {
        if (prompt.includes('day-016-number-base')) {
          return {
            commitMessage: 'feat(day-016): add number base converter',
            summary: 'Added number-base tool',
            edits: [
              { path: 'src/tools/number-base.mjs', action: 'write', content: 'export const ok = 16;\n' },
              { path: 'test/number-base.test.mjs', action: 'write', content: '// test 16\n' },
            ],
          };
        }
        return {
          commitMessage: 'feat(day-017): add password entropy analyzer',
          summary: 'Added password-entropy tool',
          edits: [
            { path: 'src/tools/password-entropy.mjs', action: 'write', content: 'export const ok = 17;\n' },
            { path: 'test/password-entropy.test.mjs', action: 'write', content: '// test 17\n' },
          ],
        };
      },
      execImpl: async () => ({ stdout: 'pass', stderr: '' }),
      execFileImpl: async (cmd, args, opts) => {
        gitCalls.push({ cmd, args, author: opts?.env?.GIT_AUTHOR_NAME });
        return { stdout: '', stderr: '' };
      },
    });

    const config = {
      ...structuredClone(DEFAULT_CONFIG),
      username: 'RavvyS',
      targetRepo: { owner: 'RavvyS', repo: 'devtoolkit', defaultBranch: 'main' },
      author: { name: 'RavvyS', email: 'test@example.com' },
      aiRunner: {
        ...DEFAULT_CONFIG.aiRunner,
        enabled: true,
        apiKey: 'test-key',
        allowedPathPrefixes: ['src/tools/', 'src/packs/dsa/', 'test/', 'roadmap/'],
      },
    };

    // 1. Non-empty queue skips cleanly
    const skipped = await runner.refillPrQueue({
      config,
      workspaceDir: tmp,
      github: makeGithub([{ number: 6, branch: 'milestone/day-011-html-entities' }]),
      notifier,
      count: 2,
      todayKey: '2026-12-11',
    });
    assert.equal(skipped.action, 'skipped_queue_not_empty');
    assert.equal(createdPrs.length, 0);

    // 2. Empty queue generates 2 branches, opens 2 labeled PRs, updates backlog as github-actions[bot], and notifies Telegram
    const res = await runner.refillPrQueue({
      config,
      workspaceDir: tmp,
      github: makeGithub([]),
      notifier,
      count: 2,
      todayKey: '2026-12-11',
    });
    assert.equal(res.ok, true);
    assert.equal(res.action, 'refilled_pr_queue');
    assert.equal(res.openedPrs.length, 2);
    assert.equal(createdPrs[0].head, 'milestone/day-016-number-base');
    assert.equal(createdPrs[0].title, '[Day 016] Add Number Base Converter');
    assert.deepEqual(createdPrs[0].labels, ['git100-ready']);
    assert.equal(createdPrs[1].head, 'milestone/day-017-password-entropy');

    const savedBacklog = JSON.parse(await readFile(path.join(tmp, 'roadmap', 'backlog.json'), 'utf8'));
    assert.equal(savedBacklog.tasks[0].status, 'queued_pr');
    assert.equal(savedBacklog.tasks[0].prNumber, 11);
    assert.equal(savedBacklog.tasks[1].status, 'queued_pr');
    assert.equal(savedBacklog.tasks[1].prNumber, 12);

    // Backlog commit on main uses github-actions[bot] author
    const botCommit = gitCalls.find((c) => c.args[0] === 'commit' && c.author === 'github-actions[bot]');
    assert.ok(botCommit, 'Expected backlog.json update commit authored by github-actions[bot]');

    assert.equal(notifications.length, 1);
    assert.match(notifications[0].title, /Reloaded PR Queue \(2 PRs\)/i);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
