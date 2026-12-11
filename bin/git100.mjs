#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { createAiTaskRunner } from '../src/ai-runner.mjs';
import { loadConfig, validateConfig } from '../src/config.mjs';
import { createGitHubClient } from '../src/github.mjs';
import { createNotifier } from '../src/notifier.mjs';
import { runHybridEngine } from '../src/engine.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_ROOT = path.resolve(__dirname, '..');

/**
 * Loads optional .env file from cwd without external dependencies.
 */
async function loadDotEnv(cwd) {
  const envPath = path.resolve(cwd, '.env');
  try {
    const text = await readFile(envPath, 'utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

export function parseCliArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const stripped = token.slice(2);
      const eq = stripped.indexOf('=');
      if (eq >= 0) {
        flags[stripped.slice(0, eq)] = stripped.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[stripped] = next;
          i += 1;
        } else {
          flags[stripped] = true;
        }
      }
    } else {
      positional.push(token);
    }
  }
  return { command: positional[0] || 'help', args: positional.slice(1), flags };
}

function formatStatusReport(result, config) {
  const { stats, utcOverlap } = result;
  const lines = [
    `Git100 — 365-Day Hybrid Streak Engine`,
    `────────────────────────────────────────────────────`,
    `User / Target   : ${config.username} -> ${config.targetRepo.owner}/${config.targetRepo.repo} (${config.targetRepo.defaultBranch})`,
    `Date (${config.timezone}) : ${result.todayKey}  ${utcOverlap.alignedWithUtc ? '[UTC aligned]' : `[local: ${utcOverlap.localDate}, UTC: ${utcOverlap.utcDate}]`}`,
    `Today Status    : ${stats.committedToday ? `DONE (${stats.todayCount} contribution(s))` : 'PENDING (0 contributions)'}`,
    `Current Streak  : ${stats.currentStreak} / ${stats.targetDays} days (${stats.progressPercent}%)`,
    `Longest Streak  : ${stats.longestStreak} days | Active in window: ${stats.activeDaysInWindow} days`,
    `PR Queue (${config.prQueue.label}) : ${result.queueDepth} open PR(s)${result.nextQueuedPr ? ` — Next: #${result.nextQueuedPr.number} "${result.nextQueuedPr.title}"` : ''}`,
    `AI Task Backlog : ${result.pendingAiTasks} pending task(s) [AI Runner: ${config.aiRunner.enabled ? 'ENABLED' : 'disabled'}]${result.nextAiTask ? ` — Next: ${result.nextAiTask.id} "${result.nextAiTask.title}"` : ''}`,
    `Action Result   : ${result.action}${result.reason ? ` (${result.reason})` : ''}${result.message ? ` — ${result.message}` : ''}`,
    ...(result.aiResult?.commitMessage
      ? [`AI Commit       : ${result.aiResult.commitMessage} | Files: ${(result.aiResult.editedFiles || []).join(', ')} (attempts: ${result.aiResult.attempts || 1})`]
      : []),
    ...(result.aiResult && !result.aiResult.ok
      ? [`AI Detail       : ${result.aiResult.message}${result.aiResult.output ? `\n${result.aiResult.output}` : ''}`]
      : []),
  ];
  return lines.join('\n');
}

function printHelp() {
  console.log(`Git100 — 365-Day Hybrid GitHub Streak CLI

Usage:
  git100 status [--json] [--config <path>]
      Check today's live GitHub contributions, 365-day streak, PR queue, and AI backlog.

  git100 run [--mode=fallback|remind|status] [--dry-run] [--force] [--workspace <dir>] [--json]
      Execute the hybrid streak engine (Priority 0: Activity Check -> 1: PR Queue -> 2: AI Task -> 3: Alert).

  git100 trigger [--mode=fallback|remind] [--dry-run] [--force] [--workflow daily-fallback.yml]
      Remotely trigger the GitHub Actions workflow via workflow_dispatch.

  git100 queue-pr --day <number> --title "<title>" [--branch <name>] [--body "<text>"]
      Push the current branch (or create milestone/day-NNN) and open a PR labeled git100-ready.

  git100 refill-prs [--count 5] [--dry-run] [--force] [--workspace <dir>] [--json]
      Use Gemini AI to build, test, and open a fresh batch of git100-ready PRs when the PR queue is empty.

  git100 init-target <project-dir> [--owner <owner>] [--repo <repo>] [--branch main] [--test-cmd "npm test"]
      Attach Git100 workflows, config, and backlog template to any real output project repository.

  git100 serve-pwa [--port 4173] [--host 0.0.0.0]
      Serve the installable mobile-first Git100 PWA dashboard locally.
`);
}

async function handleInitTarget(targetDirArg, flags) {
  if (!targetDirArg) {
    throw new Error('Usage: git100 init-target <project-dir> [--owner <owner>] [--repo <repo>] [--test-cmd "npm test"]');
  }

  const targetDir = path.resolve(process.cwd(), targetDirArg);
  await mkdir(targetDir, { recursive: true });
  await mkdir(path.join(targetDir, '.github', 'workflows'), { recursive: true });
  await mkdir(path.join(targetDir, 'roadmap'), { recursive: true });

  const baseConfig = await loadConfig({ cwd: ENGINE_ROOT });
  const repoName = flags.repo || path.basename(targetDir);
  const owner = flags.owner || baseConfig.username || 'YOUR_GITHUB_USERNAME';
  const branch = flags.branch || 'main';
  const testCommand = flags['test-cmd'] || 'npm test';

  const targetConfig = {
    username: owner,
    targetRepo: {
      owner,
      repo: repoName,
      defaultBranch: branch,
    },
    targetDays: Number(flags['target-days'] || 365),
    timezone: flags.timezone || baseConfig.timezone || 'Asia/Colombo',
    schedule: baseConfig.schedule,
    author: baseConfig.author,
    prQueue: baseConfig.prQueue,
    aiRunner: {
      ...baseConfig.aiRunner,
      enabled: Boolean(flags['enable-ai']),
      testCommand,
    },
    reminders: {
      ntfyUrl: baseConfig.reminders.ntfyUrl,
      ntfyTopic: baseConfig.reminders.ntfyTopic,
      telegramChatId: baseConfig.reminders.telegramChatId,
      webhookUrl: baseConfig.reminders.webhookUrl,
      macosDesktop: true,
    },
  };

  await writeFile(path.join(targetDir, 'git100.config.json'), `${JSON.stringify(targetConfig, null, 2)}\n`, 'utf8');

  // Copy backlog template if target does not already have one
  const destBacklog = path.join(targetDir, 'roadmap', 'backlog.json');
  try {
    await stat(destBacklog);
  } catch {
    await copyFile(path.join(ENGINE_ROOT, 'roadmap', 'backlog.json'), destBacklog);
  }

  // Also update Git100 engine's own config so cross-repo runs point to the new real project
  const engineConfigPath = path.join(ENGINE_ROOT, 'git100.config.json');
  const engineRaw = JSON.parse(await readFile(engineConfigPath, 'utf8'));
  engineRaw.targetRepo = { owner, repo: repoName, defaultBranch: branch };
  engineRaw.aiRunner.testCommand = testCommand;
  await writeFile(engineConfigPath, `${JSON.stringify(engineRaw, null, 2)}\n`, 'utf8');

  console.log(`Attached Git100 to target project: ${targetDir}`);
  console.log(`- Target repo : ${owner}/${repoName} (${branch})`);
  console.log(`- Test gate   : ${testCommand}`);
  console.log(`- Created     : ${path.join(targetDir, 'git100.config.json')}`);
  console.log(`- Backlog     : ${destBacklog}`);
  console.log(`- Updated     : ${engineConfigPath}`);
}

async function handleQueuePr(config, flags) {
  const dayNum = Number.parseInt(String(flags.day || ''), 10);
  const title = flags.title;
  if (!Number.isFinite(dayNum) || !title) {
    throw new Error('Usage: git100 queue-pr --day <number> --title "<Milestone Title>" [--branch <name>]');
  }
  const padded = String(dayNum).padStart(3, '0');
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  const branch = flags.branch || `milestone/day-${padded}-${slug}`;
  const prTitle = `[Day ${padded}] ${title}`;
  const prBody =
    flags.body ||
    `Automated milestone PR queued for **Day ${dayNum}/${config.targetDays}**.\n\nLabeled \`${config.prQueue.label}\` for Git100 Smart Fallback squash-merge once CI passes.`;

  // Push current HEAD to the target milestone branch
  await execFileAsync('git', ['push', '-u', 'origin', `HEAD:refs/heads/${branch}`], { cwd: process.cwd() });

  const github = createGitHubClient({ token: config.token });
  const { owner, repo, defaultBranch } = config.targetRepo;
  const pr = await github.requestJson(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: prTitle,
        head: branch,
        base: defaultBranch,
        body: prBody,
      }),
    },
  );

  await github.requestJson(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${pr.number}/labels`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ labels: [config.prQueue.label] }),
    },
  );

  console.log(`Queued Milestone PR #${pr.number}: ${pr.html_url}`);
}

async function handleServePwa(flags) {
  const port = Number(flags.port || 4173);
  const host = String(flags.host || '127.0.0.1');
  const pwaDir = path.join(ENGINE_ROOT, 'pwa');

  const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
  };

  const server = http.createServer(async (req, res) => {
    try {
      const reqPath = (req.url || '/').split('?')[0];
      const safeRel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
      const fullPath = path.resolve(pwaDir, safeRel);
      if (!fullPath.startsWith(pwaDir)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      const data = await readFile(fullPath);
      const ext = path.extname(fullPath);
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });

  server.listen(port, host, () => {
    console.log(`Git100 Mobile PWA running at http://${host}:${port}`);
    console.log('Open on your phone (same Wi-Fi with --host 0.0.0.0) or deploy pwa/ to GitHub Pages.');
  });
}

async function main() {
  const cwd = process.cwd();
  await loadDotEnv(cwd);
  const { command, args, flags } = parseCliArgs(process.argv.slice(2));

  if (command === 'help' || flags.help) {
    printHelp();
    return;
  }

  if (command === 'serve-pwa') {
    await handleServePwa(flags);
    return;
  }

  if (command === 'init-target') {
    await handleInitTarget(args[0], flags);
    return;
  }

  const config = await loadConfig({ cwd, configPath: flags.config });
  const errors = validateConfig(config);
  if (errors.length > 0) {
    console.error('Configuration error(s):');
    for (const err of errors) console.error(`  - ${err}`);
    process.exitCode = 1;
    return;
  }

  if (command === 'queue-pr') {
    await handleQueuePr(config, flags);
    return;
  }

  const github = createGitHubClient({ token: config.token });
  const notifier = createNotifier(config.reminders);
  const aiRunner = createAiTaskRunner();

  if (command === 'refill-prs') {
    const workspaceDir = flags.workspace ? path.resolve(cwd, String(flags.workspace)) : cwd;
    const count = flags.count ? Number.parseInt(String(flags.count), 10) : config.prQueue.autoRefillBatchSize || 5;
    const result = await aiRunner.refillPrQueue({
      config,
      workspaceDir,
      github,
      notifier,
      count,
      force: Boolean(flags.force),
      dryRun: Boolean(flags['dry-run']),
    });
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Git100 AI PR Queue Loader`);
      console.log(`────────────────────────────────────────────────────`);
      console.log(`Target Repo : ${config.targetRepo.owner}/${config.targetRepo.repo} (${config.targetRepo.defaultBranch})`);
      console.log(`Action      : ${result.action}${result.dryRun ? ' [DRY RUN]' : ''}`);
      console.log(`Opened PRs  : ${result.openedPrs.length} | Failed: ${result.failedTasks.length}`);
      for (const pr of result.openedPrs) {
        console.log(
          `  - ${pr.dryRun ? '[DRY RUN]' : `#${pr.number}`} Day ${pr.day}: ${pr.title} (${pr.branch}) [${pr.editedFiles.join(', ')}] (attempts: ${pr.attempts})`,
        );
      }
      for (const fail of result.failedTasks) {
        console.log(`  ! Failed ${fail.taskId} (${fail.reason}): ${fail.message}`);
      }
      if (result.message) {
        console.log(`Detail      : ${result.message}`);
      }
    }
    return;
  }

  if (command === 'trigger') {
    const workflowId = String(flags.workflow || 'daily-fallback.yml');
    const mode = String(flags.mode || 'fallback');
    await github.triggerWorkflowDispatch({
      owner: config.targetRepo.owner,
      repo: config.targetRepo.repo,
      workflowId,
      ref: config.targetRepo.defaultBranch,
      inputs: {
        mode,
        dry_run: String(Boolean(flags['dry-run'])),
        force: String(Boolean(flags.force)),
      },
    });
    console.log(`Triggered workflow_dispatch on ${config.targetRepo.owner}/${config.targetRepo.repo} (${workflowId}, mode=${mode}).`);
    return;
  }

  const mode = command === 'status' ? 'status' : String(flags.mode || 'fallback');
  const workspaceDir = flags.workspace ? path.resolve(cwd, String(flags.workspace)) : cwd;
  const statePath = path.resolve(cwd, 'streak-state.json');

  const result = await runHybridEngine({
    mode,
    dryRun: Boolean(flags['dry-run']),
    force: Boolean(flags.force),
    config,
    github,
    notifier,
    aiRunner,
    workspaceDir,
    statePath,
  });

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatStatusReport(result, config));
  }
}

async function notifyFatalCrash(err) {
  try {
    const config = await loadConfig({ cwd: process.cwd() }).catch(() => ({
      reminders: {
        ntfyUrl: process.env.NTFY_URL || 'https://ntfy.sh',
        ntfyTopic: process.env.NTFY_TOPIC || '',
        telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
        telegramChatId: process.env.TELEGRAM_CHAT_ID || '',
        webhookUrl: process.env.WEBHOOK_URL || '',
        macosDesktop: false,
      },
    }));
    const notifier = createNotifier(config.reminders);
    const runUrl =
      process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
        ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
        : '';
    await notifier.send({
      title: 'Git100 ERROR — Manual Check Required!',
      message: `Git100 encountered an unexpected error and could not verify or push today's streak commit.\n\nError: ${err?.message || String(err)}\n\nPlease check GitHub Actions and push manually if needed before midnight.`,
      priority: 'urgent',
      tags: ['rotating_light'],
      clickUrl: runUrl,
    });
  } catch (notifyErr) {
    console.error(`Failed to dispatch crash alert: ${notifyErr.message}`);
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch(async (err) => {
    console.error(`Git100 error: ${err.message}`);
    await notifyFatalCrash(err);
    process.exitCode = 1;
  });
}
