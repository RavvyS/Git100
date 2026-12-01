import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm } from 'node:fs/promises';

import { DEFAULT_CONFIG } from '../src/config.mjs';
import { runHybridEngine } from '../src/engine.mjs';

function makeConfig(overrides = {}) {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    username: 'RavvyS',
    token: 'fake-token',
    targetRepo: { owner: 'RavvyS', repo: 'demo-app', defaultBranch: 'main' },
    ...overrides,
  };
}

function makeFakeDeps({ todayCount = 0, prs = [], ciBySha = {}, aiResult = null }) {
  const merged = [];
  const notifications = [];
  const aiCalls = [];

  const github = {
    async getContributionSnapshot({ todayKey }) {
      return {
        username: 'RavvyS',
        todayKey,
        exactTodayCount: todayCount,
        days: [
          { date: '2026-11-26', contributionCount: 2 },
          { date: '2026-11-27', contributionCount: 1 },
          { date: todayKey, contributionCount: todayCount },
        ],
      };
    },
    async listQueuedMilestonePRs() {
      return prs;
    },
    async getCommitCiStatus({ sha }) {
      return ciBySha[sha] || { state: 'green', totalChecks: 1, checks: [{ name: 'ci', conclusion: 'success' }] };
    },
    async squashMergePullRequest(payload) {
      merged.push(payload);
      return { merged: true, sha: `merged-${payload.sha}` };
    },
  };

  const notifier = {
    async send(note) {
      notifications.push(note);
      return [{ channel: 'mock', ok: true }];
    },
  };

  const aiRunner = {
    async runNextTask(args) {
      aiCalls.push(args);
      return aiResult || { ok: false, reason: 'backlog_empty', message: 'Empty backlog' };
    },
  };

  return { github, notifier, aiRunner, merged, notifications, aiCalls };
}

test('Priority 0: skips automated push when user already contributed today', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'git100-eng-'));
  try {
    const config = makeConfig();
    const deps = makeFakeDeps({
      todayCount: 3,
      prs: [{ number: 10, title: '[Day 001] Setup', sha: 'sha-10', htmlUrl: 'https://github.com/RavvyS/demo-app/pull/10' }],
    });

    const result = await runHybridEngine({
      mode: 'fallback',
      config,
      ...deps,
      now: new Date('2026-11-28T16:47:00.000Z'),
      workspaceDir: tmp,
      statePath: path.join(tmp, 'streak-state.json'),
    });

    assert.equal(result.action, 'skipped_already_active');
    assert.equal(deps.merged.length, 0);
    assert.equal(deps.aiCalls.length, 0);
    // Queue has 1 PR (< lowWaterMark 5), so a low-queue warning should still be sent
    assert.equal(deps.notifications.length, 1);
    assert.match(deps.notifications[0].title, /Queue Low/i);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Priority 1: skips failing CI PR and squash-merges next CI-green milestone PR', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'git100-eng-'));
  try {
    const config = makeConfig();
    const prs = [
      { number: 11, title: '[Day 001] Broken PR', sha: 'sha-bad', htmlUrl: 'https://github.com/RavvyS/demo-app/pull/11' },
      { number: 12, title: '[Day 002] Good PR', sha: 'sha-good', htmlUrl: 'https://github.com/RavvyS/demo-app/pull/12' },
    ];
    const deps = makeFakeDeps({
      todayCount: 0,
      prs,
      ciBySha: {
        'sha-bad': { state: 'failing', totalChecks: 1, checks: [{ name: 'ci', conclusion: 'failure' }] },
        'sha-good': { state: 'green', totalChecks: 1, checks: [{ name: 'ci', conclusion: 'success' }] },
      },
    });

    const statePath = path.join(tmp, 'streak-state.json');
    const result = await runHybridEngine({
      mode: 'fallback',
      config,
      ...deps,
      now: new Date('2026-11-28T16:47:00.000Z'),
      workspaceDir: tmp,
      statePath,
    });

    assert.equal(result.action, 'shipped_milestone_pr');
    assert.equal(result.shippedPr.number, 12);
    assert.equal(deps.merged.length, 1);
    assert.equal(deps.merged[0].pullNumber, 12);
    assert.equal(deps.aiCalls.length, 0);

    const savedState = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal(savedState.totalAutomatedShips, 1);
    assert.equal(savedState.lastShippedDate, '2026-11-28');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Priority 2: falls back to AI task runner when PR queue is empty and AI is enabled', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'git100-eng-'));
  try {
    const config = makeConfig({ aiRunner: { ...DEFAULT_CONFIG.aiRunner, enabled: true } });
    const deps = makeFakeDeps({
      todayCount: 0,
      prs: [],
      aiResult: {
        ok: true,
        task: { id: 'task-001', title: 'Add validation tests' },
        commitMessage: 'test: add validation boundary cases',
        editedFiles: ['test/util.test.mjs'],
      },
    });

    const result = await runHybridEngine({
      mode: 'fallback',
      config,
      ...deps,
      now: new Date('2026-11-28T16:47:00.000Z'),
      workspaceDir: tmp,
      statePath: path.join(tmp, 'streak-state.json'),
    });

    assert.equal(result.action, 'shipped_ai_task');
    assert.equal(deps.aiCalls.length, 1);
    assert.equal(deps.notifications.length, 1);
    assert.match(deps.notifications[0].title, /AI Task Shipped/i);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Priority 3: alerts urgently when AI task runner fails CI gate', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'git100-eng-'));
  try {
    const config = makeConfig({ aiRunner: { ...DEFAULT_CONFIG.aiRunner, enabled: true } });
    const deps = makeFakeDeps({
      todayCount: 0,
      prs: [],
      aiResult: {
        ok: false,
        reason: 'ci_failed',
        task: { id: 'task-001', title: 'Add tests' },
        message: 'Verification failed',
      },
    });

    const result = await runHybridEngine({
      mode: 'fallback',
      config,
      ...deps,
      now: new Date('2026-11-28T16:47:00.000Z'),
      workspaceDir: tmp,
      statePath: path.join(tmp, 'streak-state.json'),
    });

    assert.equal(result.action, 'alert_manual_needed');
    assert.equal(result.reason, 'ci_failed');
    assert.equal(deps.notifications[0].priority, 'urgent');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Dry-run never merges PRs or modifies state file', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'git100-eng-'));
  try {
    const config = makeConfig();
    const deps = makeFakeDeps({
      todayCount: 0,
      prs: [{ number: 5, title: '[Day 005] Dry run PR', sha: 'sha-5', htmlUrl: 'https://github.com/RavvyS/demo-app/pull/5' }],
    });

    const statePath = path.join(tmp, 'streak-state.json');
    const result = await runHybridEngine({
      mode: 'fallback',
      dryRun: true,
      config,
      ...deps,
      now: new Date('2026-11-28T16:47:00.000Z'),
      workspaceDir: tmp,
      statePath,
    });

    assert.equal(result.action, 'shipped_milestone_pr');
    assert.equal(result.mergeResult.dryRun, true);
    assert.equal(deps.merged.length, 0);
    await assert.rejects(() => readFile(statePath, 'utf8'), { code: 'ENOENT' });
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Fault tolerance: if first PR fails to merge (409), engine ships next PR and warns on Telegram', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'git100-merge-err-'));
  try {
    const config = makeConfig();
    const prs = [
      { number: 2, title: '[Day 007] Conflicted PR', sha: 'sha-2', htmlUrl: 'https://github.com/RavvyS/demo-app/pull/2' },
      { number: 3, title: '[Day 008] Clean PR', sha: 'sha-3', htmlUrl: 'https://github.com/RavvyS/demo-app/pull/3' },
    ];
    const deps = makeFakeDeps({ todayCount: 0, prs });
    deps.github.squashMergePullRequest = async (payload) => {
      if (payload.pullNumber === 2) {
        throw new Error('GitHub API 405: Pull Request is not mergeable');
      }
      deps.merged.push(payload);
      return { merged: true, sha: `merged-${payload.sha}` };
    };

    const result = await runHybridEngine({
      mode: 'fallback',
      config,
      ...deps,
      now: new Date('2026-12-01T16:47:00.000Z'),
      workspaceDir: tmp,
      statePath: path.join(tmp, 'streak-state.json'),
    });

    assert.equal(result.action, 'shipped_milestone_pr');
    assert.equal(result.shippedPr.number, 3);
    assert.equal(result.mergeErrors.length, 1);
    assert.equal(deps.notifications[0].priority, 'high');
    assert.match(deps.notifications[0].message, /failed to merge and need manual check.*#2/i);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Remind mode sends daily secured confirmation when user already committed today', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'git100-remind-ok-'));
  try {
    const config = makeConfig();
    const deps = makeFakeDeps({
      todayCount: 3,
      prs: Array.from({ length: 6 }, (_, i) => ({ number: i + 1, title: `PR ${i + 1}`, sha: `s-${i}` })),
    });

    const result = await runHybridEngine({
      mode: 'remind',
      config,
      ...deps,
      now: new Date('2026-12-01T14:47:00.000Z'),
      workspaceDir: tmp,
      statePath: path.join(tmp, 'streak-state.json'),
    });

    assert.equal(result.action, 'skipped_already_active');
    assert.equal(deps.notifications.length, 1);
    assert.match(deps.notifications[0].title, /Secured/i);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
