import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';

import { parseCliArgs } from '../bin/git100.mjs';
import { extractMilestoneOrder } from '../src/github.mjs';

const execFileAsync = promisify(execFile);

test('parseCliArgs parses positional commands and flags', () => {
  const parsed = parseCliArgs(['run', '--mode=fallback', '--dry-run', '--workspace', './target']);
  assert.equal(parsed.command, 'run');
  assert.equal(parsed.flags.mode, 'fallback');
  assert.equal(parsed.flags['dry-run'], true);
  assert.equal(parsed.flags.workspace, './target');
});

test('extractMilestoneOrder sorts roadmap day branches before unnumbered PRs', () => {
  const prs = [
    { number: 2, title: 'Fix typo', head: { ref: 'fix/typo' } },
    { number: 9, title: '[Day 014] Chart UI', head: { ref: 'feat/chart' } },
    { number: 25, title: 'Auth module', head: { ref: 'milestone/day-003-auth' } },
  ];
  const sorted = [...prs].sort((a, b) => extractMilestoneOrder(a) - extractMilestoneOrder(b));
  assert.deepEqual(
    sorted.map((p) => p.number),
    [25, 9, 2],
  );
});

test('CLI help exits 0 and documents init-target and serve-pwa', async () => {
  const { stdout } = await execFileAsync('node', ['bin/git100.mjs', 'help'], {
    cwd: process.cwd(),
  });
  assert.match(stdout, /init-target/);
  assert.match(stdout, /serve-pwa/);
});

test('init-target scaffolds target project config and backlog without corrupting engine config', async () => {
  const engineConfigPath = path.resolve(process.cwd(), 'git100.config.json');
  const originalEngineConfig = await readFile(engineConfigPath, 'utf8');
  const tmpTarget = await mkdtemp(path.join(os.tmpdir(), 'git100-target-'));
  try {
    await execFileAsync(
      'node',
      ['bin/git100.mjs', 'init-target', tmpTarget, '--owner', 'RavvyS', '--repo', 'real-app', '--test-cmd', 'npm test'],
      { cwd: process.cwd() },
    );

    const targetCfg = JSON.parse(await readFile(path.join(tmpTarget, 'git100.config.json'), 'utf8'));
    assert.equal(targetCfg.targetRepo.owner, 'RavvyS');
    assert.equal(targetCfg.targetRepo.repo, 'real-app');
    assert.equal(targetCfg.targetDays, 365);

    const backlog = JSON.parse(await readFile(path.join(tmpTarget, 'roadmap', 'backlog.json'), 'utf8'));
    assert.ok(Array.isArray(backlog.tasks) && backlog.tasks.length >= 1);
  } finally {
    await writeFile(engineConfigPath, originalEngineConfig, 'utf8');
    await rm(tmpTarget, { recursive: true, force: true });
  }
});
