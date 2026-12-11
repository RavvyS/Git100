import path from 'node:path';
import { calculateStreakStats, getUtcOverlapInfo } from './date.mjs';
import { readStreakState, writeStreakState } from './config.mjs';
import { peekNextBacklogTask } from './ai-runner.mjs';

/**
 * Core 365-Day Hybrid Streak Engine:
 *   Priority 0: Smart Activity Check (if user already contributed anywhere on GitHub today -> skip)
 *   Priority 1: Pre-built CI-Green Milestone PR Queue (squash-merge with today's timestamp)
 *   Priority 2: AI Task Runner on scoped backlog items behind strict test verification
 *   Priority 3: Urgent Reminder Alert if nothing could be safely shipped
 */
export async function runHybridEngine({
  mode = 'fallback',
  dryRun = false,
  force = false,
  config,
  github,
  notifier,
  aiRunner,
  now = new Date(),
  workspaceDir = config.cwd || process.cwd(),
  statePath = path.resolve(workspaceDir, 'streak-state.json'),
}) {
  const utcOverlap = getUtcOverlapInfo(now, config.timezone);
  // GitHub's GraphQL contributionCalendar buckets commits by UTC calendar date.
  // During the post-midnight local / pre-midnight UTC split window (e.g. 00:00-05:29 IST = 18:30-23:59 UTC),
  // any commit pushed right now credits `utcDate`, so evaluate against `utcDate` instead of tomorrow's empty UTC bucket.
  const todayKey =
    !utcOverlap.alignedWithUtc && utcOverlap.utcDate < utcOverlap.localDate
      ? utcOverlap.utcDate
      : utcOverlap.localDate;

  // 1. Live GitHub contribution snapshot across all repositories
  const snapshot = await github.getContributionSnapshot({
    username: config.username,
    todayKey,
    timeZone: config.timezone,
    targetDays: config.targetDays,
  });

  const stats = calculateStreakStats(snapshot.days, todayKey, config.targetDays);

  // 2. Inspect PR Queue & AI Backlog readiness
  const queuedPrs = config.prQueue.enabled
    ? await github.listQueuedMilestonePRs({
        owner: config.targetRepo.owner,
        repo: config.targetRepo.repo,
        label: config.prQueue.label,
        defaultBranch: config.targetRepo.defaultBranch,
        allowedAuthor: config.username,
        sameRepoOnly: true,
      })
    : [];

  const backlogInfo = await peekNextBacklogTask(workspaceDir, config.aiRunner.backlogPath);

  const repoUrl = `https://github.com/${config.targetRepo.owner}/${config.targetRepo.repo}`;
  const summaryBase = {
    mode,
    dryRun,
    force,
    todayKey,
    utcOverlap,
    stats,
    queueDepth: queuedPrs.length,
    nextQueuedPr: queuedPrs[0] || null,
    pendingAiTasks: backlogInfo.pendingCount,
    nextAiTask: backlogInfo.nextTask,
  };

  // --- STATUS MODE ---
  if (mode === 'status') {
    return { ...summaryBase, action: 'status_checked' };
  }

  const persistRun = async (action, details = {}) => {
    if (dryRun) return;
    const state = await readStreakState(statePath);
    const nextState = {
      ...state,
      targetDays: config.targetDays,
      startedAt: state.startedAt || todayKey,
      lastRunAt: now.toISOString(),
      lastAction: action,
      lastShippedDate: details.shipped ? todayKey : state.lastShippedDate,
      lastRefillDispatchedDate: details.refillDispatched ? todayKey : state.lastRefillDispatchedDate || null,
      totalAutomatedShips: Number(state.totalAutomatedShips || 0) + (details.shipped ? 1 : 0),
      history: [
        { date: todayKey, at: now.toISOString(), action, ...details },
        ...(state.history || []),
      ].slice(0, 60),
    };
    await writeStreakState(statePath, nextState);
  };

  const maybeDispatchPrQueueRefill = async (remainingCount) => {
    if (
      dryRun ||
      remainingCount > 0 ||
      !config.prQueue.enabled ||
      config.prQueue.autoRefill === false ||
      !config.aiRunner.enabled ||
      typeof github.triggerWorkflowDispatch !== 'function'
    ) {
      return { dispatched: false };
    }

    const engineOwner = config.engineRepo?.owner;
    const engineRepoName = config.engineRepo?.repo;
    if (!engineOwner || !engineRepoName) {
      return { dispatched: false };
    }

    const state = await readStreakState(statePath);
    if (state.lastRefillDispatchedDate === todayKey) {
      return { dispatched: false, alreadyDispatchedToday: true };
    }

    try {
      await github.triggerWorkflowDispatch({
        owner: engineOwner,
        repo: engineRepoName,
        workflowId: 'refill-pr-queue.yml',
        ref: config.engineRepo?.defaultBranch || 'main',
        inputs: {
          count: String(config.prQueue.autoRefillBatchSize || 5),
          dry_run: 'false',
          force: 'false',
        },
      });
      await writeStreakState(statePath, {
        ...state,
        lastRefillDispatchedDate: todayKey,
      });
      return { dispatched: true };
    } catch (err) {
      return { dispatched: false, error: err.message };
    }
  };

  const maybeWarnLowQueue = async (remainingCount, refillTriggered = false) => {
    if (refillTriggered) return;
    if (config.prQueue.enabled && remainingCount < config.prQueue.lowWaterMark) {
      const aiNote = config.aiRunner.enabled
        ? ' Tier-2 AI fallback & auto PR refill are active, or queue a fresh batch of PRs manually.'
        : ` Queue a fresh batch so your ${config.targetDays}-day streak stays automated.`;
      await notifier.send({
        title: `Git100: Milestone PR Queue Low (${remainingCount} left)`,
        message: `Only ${remainingCount} PR(s) labeled "${config.prQueue.label}" remain in ${config.targetRepo.owner}/${config.targetRepo.repo}.${aiNote}`,
        priority: config.aiRunner.enabled ? 'default' : 'high',
        tags: ['warning'],
        clickUrl: `${repoUrl}/pulls`,
      });
    }
  };

  // --- REMIND MODE (Daily 20:17 Status Report) ---
  if (mode === 'remind') {
    if (stats.committedToday && !force) {
      const notifications = await notifier.send({
        title: `Git100 Daily Check — Day ${stats.currentStreak}/${config.targetDays} Secured`,
        message: `You already have ${stats.todayCount} GitHub contribution(s) today (${todayKey}). Longest streak: ${stats.longestStreak}d | PR queue: ${queuedPrs.length} | AI tasks: ${backlogInfo.pendingCount}. No automated push needed tonight.`,
        priority: 'low',
        tags: ['white_check_mark'],
        clickUrl: repoUrl,
      });
      await maybeWarnLowQueue(queuedPrs.length);
      return { ...summaryBase, action: 'skipped_already_active', notifications };
    }

    const nextTargetDesc = queuedPrs[0]
      ? `Next queued PR: #${queuedPrs[0].number} "${queuedPrs[0].title}" (${queuedPrs.length} queued).`
      : backlogInfo.nextTask && config.aiRunner.enabled
        ? `PR queue empty; AI fallback will run "${backlogInfo.nextTask.title}".`
        : config.aiRunner.enabled && config.aiRunner.autoRefill !== false
          ? 'PR queue empty; AI fallback will auto-refill the backlog from the 365-day roadmap.'
          : 'PR queue is empty and AI fallback is off — push a commit manually before midnight!';

    const notifications = await notifier.send({
      title: `Git100 Reminder — Day ${stats.currentStreak + 1}/${config.targetDays} Pending`,
      message: `No GitHub contributions detected yet for ${todayKey}. ${nextTargetDesc} Automated fallback window starts at 21:45 (${config.timezone}).`,
      priority: 'high',
      tags: ['bell'],
      clickUrl: `${repoUrl}/actions`,
    });

    return { ...summaryBase, action: 'reminder_sent', notifications };
  }

  // --- FALLBACK (HYBRID SHIP) MODE ---
  // Priority 0: Smart Activity Detection (skip without dirtying streak-state.json unless PR queue hits 0)
  if (stats.committedToday && !force) {
    const refillStatus = await maybeDispatchPrQueueRefill(queuedPrs.length);
    await maybeWarnLowQueue(queuedPrs.length, refillStatus.dispatched);
    return {
      ...summaryBase,
      action: 'skipped_already_active',
      prRefill: refillStatus,
      message: `Already have ${stats.todayCount} GitHub contribution(s) on ${todayKey}. Skipping automated push.${refillStatus.dispatched ? ' Dispatched AI PR queue refill because queue is empty.' : ''}`,
    };
  }

  // Priority 1: Pre-built CI-Green Milestone PR Queue (fault-tolerant per PR)
  const skippedPrs = [];
  const mergeErrors = [];
  if (config.prQueue.enabled && queuedPrs.length > 0) {
    for (const pr of queuedPrs) {
      let ci = { state: 'green', totalChecks: 0, checks: [] };
      if (config.prQueue.requireCiGreen) {
        try {
          ci = await github.getCommitCiStatus({
            owner: config.targetRepo.owner,
            repo: config.targetRepo.repo,
            sha: pr.sha,
            requireAtLeastOneCheck: config.prQueue.requireAtLeastOneCheck,
          });
        } catch (ciErr) {
          skippedPrs.push({ number: pr.number, title: pr.title, ciState: `check_error:${ciErr.message}` });
          continue;
        }
      }

      if (ci.state === 'green') {
        const commitTitle = `${pr.title} (#${pr.number})`;
        const commitMessage = `Shipped by Git100 365-day hybrid streak engine for ${todayKey} (${config.timezone}).`;

        let mergeResult = { dryRun: true };
        if (!dryRun) {
          try {
            mergeResult = await github.squashMergePullRequest({
              owner: config.targetRepo.owner,
              repo: config.targetRepo.repo,
              pullNumber: pr.number,
              sha: pr.sha,
              commitTitle,
              commitMessage,
            });
          } catch (mergeErr) {
            mergeErrors.push({ number: pr.number, title: pr.title, error: mergeErr.message });
            skippedPrs.push({ number: pr.number, title: pr.title, ciState: `merge_error:${mergeErr.message}` });
            continue;
          }
        }

        const remainingQueue = Math.max(0, queuedPrs.length - 1);
        await persistRun('shipped_milestone_pr', {
          shipped: true,
          prNumber: pr.number,
          prTitle: pr.title,
          sha: mergeResult.sha || pr.sha,
        });

        const refillStatus = await maybeDispatchPrQueueRefill(remainingQueue);
        const refillNote = refillStatus.dispatched
          ? ` PR queue is now empty — dispatched AI PR queue auto-refill for the next ${config.prQueue.autoRefillBatchSize || 5} PRs.`
          : refillStatus.error
            ? ` Note: failed to dispatch AI PR queue auto-refill (${refillStatus.error}).`
            : '';

        const mergeWarnNote = mergeErrors.length
          ? ` Warning: earlier PR(s) failed to merge and need manual check: ${mergeErrors.map((e) => `#${e.number} (${e.error})`).join('; ')}.`
          : '';

        await notifier.send({
          title: `Git100 Shipped PR #${pr.number} (Day ${stats.currentStreak + 1}/${config.targetDays})`,
          message: `${dryRun ? '[DRY RUN] Would squash-merge' : 'Squash-merged'} "${pr.title}" into ${config.targetRepo.defaultBranch}. Remaining queued PRs: ${remainingQueue}.${refillNote}${mergeWarnNote}`,
          priority: mergeErrors.length ? 'high' : 'default',
          tags: ['white_check_mark'],
          clickUrl: pr.htmlUrl,
        });

        await maybeWarnLowQueue(remainingQueue, refillStatus.dispatched);

        return {
          ...summaryBase,
          action: 'shipped_milestone_pr',
          shippedPr: pr,
          ci,
          mergeResult,
          mergeErrors,
          remainingQueue,
          prRefill: refillStatus,
        };
      }

      skippedPrs.push({ number: pr.number, title: pr.title, ciState: ci.state });
    }
  }

  // Priority 2: Autonomous AI Task Runner (only if queue had no CI-green PR)
  if (config.aiRunner.enabled && aiRunner) {
    let aiResult;
    try {
      aiResult = await aiRunner.runNextTask({
        config,
        workspaceDir,
        dryRun,
        todayKey,
      });
    } catch (err) {
      aiResult = {
        ok: false,
        reason: 'ai_api_error',
        task: backlogInfo.nextTask,
        message: err.message,
      };
    }

    if (aiResult.ok) {
      await persistRun('shipped_ai_task', {
        shipped: true,
        taskId: aiResult.task.id,
        commitMessage: aiResult.commitMessage,
        editedFiles: aiResult.editedFiles,
      });

      const refillStatus = await maybeDispatchPrQueueRefill(queuedPrs.length);
      const refillNote = refillStatus.dispatched
        ? ` Also dispatched AI PR queue auto-refill for the next ${config.prQueue.autoRefillBatchSize || 5} PRs.`
        : '';

      await notifier.send({
        title: `Git100 AI Task Shipped (Day ${stats.currentStreak + 1}/${config.targetDays})`,
        message: `${dryRun ? '[DRY RUN] Verified' : 'Committed'} "${aiResult.commitMessage}" (${aiResult.editedFiles.length} file(s), tests passed).${refillNote}`,
        priority: 'default',
        tags: ['robot'],
        clickUrl: repoUrl,
      });

      return {
        ...summaryBase,
        action: 'shipped_ai_task',
        skippedPrs,
        aiResult,
        prRefill: refillStatus,
      };
    }

    await persistRun('ai_task_failed', {
      shipped: false,
      reason: aiResult.reason,
      taskId: aiResult.task?.id || null,
    });

    await notifier.send({
      title: `Git100 Action Needed — Day ${stats.currentStreak + 1}/${config.targetDays} Unpushed`,
      message: `No ready PRs merged and AI fallback aborted safely (${aiResult.reason}): ${aiResult.message} Push manually before midnight!`,
      priority: 'urgent',
      tags: ['rotating_light'],
      clickUrl: repoUrl,
    });

    return {
      ...summaryBase,
      action: 'alert_manual_needed',
      reason: aiResult.reason,
      skippedPrs,
      aiResult,
    };
  }

  // Priority 3: Urgent Alert (queue empty or all PRs blocked on CI, and AI runner disabled)
  const reason = skippedPrs.length > 0 ? 'all_queued_prs_ci_not_green' : 'queue_empty_ai_disabled';
  await persistRun('alert_manual_needed', { shipped: false, reason, skippedPrs });

  const detailMsg =
    skippedPrs.length > 0
      ? `Found ${skippedPrs.length} queued PR(s), but none had green CI (${skippedPrs.map((p) => `#${p.number}:${p.ciState}`).join(', ')}).`
      : `No PRs labeled "${config.prQueue.label}" are queued and AI fallback is disabled.`;

  await notifier.send({
    title: `Git100 Urgent — Push Needed for ${todayKey}`,
    message: `No GitHub contributions detected today and nothing could be auto-shipped. ${detailMsg}`,
    priority: 'urgent',
    tags: ['rotating_light'],
    clickUrl: `${repoUrl}/pulls`,
  });

  return {
    ...summaryBase,
    action: 'alert_manual_needed',
    reason,
    skippedPrs,
  };
}
