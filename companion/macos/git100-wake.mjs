#!/usr/bin/env node
/**
 * Git100 macOS Laptop Wake & Online Companion
 * Runs automatically via launchd on login/wake and every 30 minutes while online:
 *  1. Checks internet connectivity cleanly (exits silently when offline).
 *  2. Queries live GitHub contribution count for today.
 *  3. Displays native macOS Notification Center alerts if today is still pending or PR queue is low.
 *  4. Optionally triggers hybrid fallback immediately if `--auto-fallback` is passed.
 */
import { readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAiTaskRunner } from '../../src/ai-runner.mjs';
import { loadConfig, validateConfig } from '../../src/config.mjs';
import { runHybridEngine } from '../../src/engine.mjs';
import { createGitHubClient } from '../../src/github.mjs';
import { createNotifier } from '../../src/notifier.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_ROOT = path.resolve(__dirname, '../..');
const CACHE_PATH = path.join(os.homedir(), '.git100-companion-cache.json');
const COOLDOWN_MS = 3 * 60 * 60 * 1000; // Avoid repeating identical desktop reminders within 3 hours

async function loadEnvFile(envPath) {
  try {
    const content = await readFile(envPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = val;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

async function isOnline() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch('https://api.github.com/zen', {
      method: 'GET',
      signal: controller.signal,
      headers: { 'User-Agent': 'git100-macos-companion' },
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function readCache() {
  try {
    return JSON.parse(await readFile(CACHE_PATH, 'utf8'));
  } catch {
    return {};
  }
}

async function writeCache(data) {
  await writeFile(CACHE_PATH, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const autoFallback = args.has('--auto-fallback');
  const notifyDone = args.has('--notify-done');
  const forceNotify = args.has('--force');

  await loadEnvFile(path.join(ENGINE_ROOT, '.env'));

  if (!(await isOnline())) {
    console.log('[git100-wake] Offline — skipping check until next wake.');
    return;
  }

  const config = await loadConfig({ cwd: ENGINE_ROOT });
  const errors = validateConfig(config);
  if (errors.length > 0) {
    console.error(`[git100-wake] Config incomplete: ${errors.join(' ')}`);
    return;
  }

  const github = createGitHubClient({ token: config.token });
  const desktopNotifier = createNotifier({ macosDesktop: true });
  const cache = await readCache();
  const nowMs = Date.now();

  const statusResult = await runHybridEngine({
    mode: 'status',
    config,
    github,
    notifier: desktopNotifier,
    workspaceDir: ENGINE_ROOT,
  });

  const { stats, todayKey, queueDepth } = statusResult;

  if (stats.committedToday) {
    if (notifyDone && cache.lastDoneNotifiedDate !== todayKey) {
      await desktopNotifier.send({
        title: `Git100: Day ${stats.currentStreak}/${config.targetDays} Complete`,
        message: `${stats.todayCount} contribution(s) recorded today (${todayKey}). Queue: ${queueDepth} PR(s).`,
      });
      cache.lastDoneNotifiedDate = todayKey;
      await writeCache(cache);
    }
    console.log(`[git100-wake] Already committed today (${stats.todayCount}). Streak: ${stats.currentStreak}/${config.targetDays}.`);
    return;
  }

  if (autoFallback) {
    const fullNotifier = createNotifier(config.reminders);
    const aiRunner = createAiTaskRunner();
    const res = await runHybridEngine({
      mode: 'fallback',
      config,
      github,
      notifier: fullNotifier,
      aiRunner,
      workspaceDir: ENGINE_ROOT,
    });
    console.log(`[git100-wake] Auto-fallback executed: ${res.action}`);
    return;
  }

  const shouldRemind =
    forceNotify ||
    cache.lastRemindedDate !== todayKey ||
    nowMs - Number(cache.lastRemindedAt || 0) >= COOLDOWN_MS;

  if (shouldRemind) {
    const nextHint = statusResult.nextQueuedPr
      ? `Next PR #${statusResult.nextQueuedPr.number} ready (${queueDepth} queued).`
      : queueDepth === 0
        ? 'PR queue is empty!'
        : `${queueDepth} PR(s) queued.`;

    await desktopNotifier.send({
      title: `Git100 Reminder — Day ${stats.currentStreak + 1}/${config.targetDays}`,
      message: `No GitHub commits yet today (${todayKey}). ${nextHint} Fallback runs at ${config.schedule.fallbackLocalTime}.`,
    });

    cache.lastRemindedDate = todayKey;
    cache.lastRemindedAt = nowMs;
    await writeCache(cache);
    console.log('[git100-wake] Sent macOS desktop reminder.');
  }
}

main().catch((err) => {
  console.error(`[git100-wake] Error: ${err.message}`);
  process.exitCode = 1;
});
