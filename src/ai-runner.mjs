import { execFile, exec } from 'node:child_process';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const FORBIDDEN_PATH_PREFIXES = ['.git/', '.github/', '.env', 'package.json', 'package-lock.json', 'bin/'];

/**
 * Validates that a model-proposed file path stays strictly within workspaceDir,
 * does not touch sensitive workflow, git, package, CLI, or secret files, and
 * (when `allowedPrefixes` is supplied) resides strictly inside an allowlisted directory.
 */
export function validateSafeEditPath(workspaceDir, relativePath, allowedPrefixes = null) {
  if (!relativePath || typeof relativePath !== 'string') {
    throw new Error('Edit path must be a non-empty string.');
  }
  const normalized = relativePath.replaceAll('\\', '/').replace(/^\/+/, '');
  if (normalized.includes('..')) {
    throw new Error(`Unsafe relative path traversal blocked: ${relativePath}`);
  }
  for (const forbidden of FORBIDDEN_PATH_PREFIXES) {
    if (normalized === forbidden || normalized.startsWith(forbidden) || normalized.endsWith('/.env')) {
      throw new Error(`Protected path cannot be modified by AI runner: ${relativePath}`);
    }
  }
  if (Array.isArray(allowedPrefixes) && allowedPrefixes.length > 0) {
    const allowed = allowedPrefixes.some((prefix) => {
      const clean = String(prefix || '')
        .replaceAll('\\', '/')
        .replace(/^\/+/, '');
      if (!clean) return false;
      const dirPrefix = clean.endsWith('/') ? clean : `${clean}/`;
      return normalized === clean || normalized.startsWith(dirPrefix);
    });
    if (!allowed) {
      throw new Error(`Path outside allowed AI directories (${allowedPrefixes.join(', ')}): ${relativePath}`);
    }
  }
  const resolvedRoot = path.resolve(workspaceDir);
  const resolvedTarget = path.resolve(resolvedRoot, normalized);
  if (!resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`Resolved path escapes workspace root: ${relativePath}`);
  }
  return { normalized, resolvedTarget };
}

/**
 * Extracts and parses strict JSON from an LLM response (handling optional markdown fences).
 */
export function parseStructuredAiPayload(rawText) {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const parsed = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('AI response is not a JSON object.');
  }
  if (!Array.isArray(parsed.edits) || parsed.edits.length === 0) {
    throw new Error('AI response must include at least one file edit.');
  }
  if (!parsed.commitMessage || typeof parsed.commitMessage !== 'string') {
    throw new Error('AI response must include a commitMessage string.');
  }
  return parsed;
}

function parseJsonObject(rawText) {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(cleaned);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function scoreFallbackGeminiModel(name) {
  let score = 0;
  // Prefer standard Flash family first (higher free-tier RPM/RPD), keep Pro as last-resort backup pool
  if (/flash/i.test(name)) score += 100;
  else if (/pro/i.test(name)) score += 20;

  // Prefer stable / latest aliases over preview/experimental builds
  if (!/preview|exp/i.test(name)) score += 30;
  if (/latest/i.test(name)) score += 10;

  // Parse numeric major.minor version (e.g. 3.8 -> 38, 2.5 -> 25)
  const verMatch = name.match(/gemini-(\d+(?:\.\d+)?)/i);
  if (verMatch) {
    score += Math.round(Number.parseFloat(verMatch[1]) * 10);
  }
  // Slightly prefer full flash over flash-lite when same generation, while still keeping lite high
  if (/lite/i.test(name)) score -= 2;
  return score;
}

async function discoverFallbackGeminiModels(apiKey, primaryModel, fetchImpl) {
  try {
    const res = await fetchImpl(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
    );
    if (!res.ok) return [];
    const data = await res.json();
    const candidates = (data.models || [])
      .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter(
        (name) =>
          name &&
          name !== primaryModel &&
          /^gemini-/i.test(name) &&
          /(?:flash|pro)/i.test(name) &&
          !/image|tts|audio|live|embedding|vision|robotics|computer-use|omni|deep-research|nano|aqa/i.test(name),
      )
      .sort((a, b) => scoreFallbackGeminiModel(b) - scoreFallbackGeminiModel(a) || b.localeCompare(a))
      .slice(0, 8);
    if (candidates.length > 0) {
      console.error(`[git100-ai] Discovered fallback models: ${candidates.join(', ')}`);
    }
    return candidates;
  } catch {
    return [];
  }
}

/**
 * Calls Gemini or an OpenAI-compatible endpoint returning raw JSON text.
 * Includes automatic backoff retries on 429/503 spikes and dynamic model failover on 404/503.
 */
async function callAiJson({ provider, model, apiKey, baseUrl, prompt, fetchImpl, retryDelayMs = 3000, onModelSuccess = null }) {
  if (!apiKey) {
    throw new Error(`AI runner enabled (${provider}), but GEMINI_API_KEY / OPENAI_API_KEY is not set.`);
  }

  if (provider === 'gemini') {
    const tryModel = async (targetModel, maxRetries) => {
      let lastErr;
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(targetModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
        console.error(`[git100-ai] Calling ${targetModel} (attempt ${attempt + 1}/${maxRetries + 1})...`);
        let res;
        try {
          res = await fetchImpl(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(90000),
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              generationConfig: {
                temperature: 0.2,
                responseMimeType: 'application/json',
              },
            }),
          });
        } catch (netErr) {
          netErr.isTransientNetwork = true;
          lastErr = netErr;
          console.error(`[git100-ai] Network/timeout error (${targetModel}): ${netErr.message}`);
          if (attempt < maxRetries) {
            await sleep(retryDelayMs * (attempt + 1));
            continue;
          }
          throw netErr;
        }
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
          console.error(`[git100-ai] Received valid response from ${targetModel}.`);
          if (typeof onModelSuccess === 'function') onModelSuccess(targetModel);
          const parts = data?.candidates?.[0]?.content?.parts || [];
          const answerPart = parts.find((p) => !p.thought && typeof p.text === 'string') || parts.at(-1);
          return answerPart?.text || '';
        }

        const errMsg = data?.error?.message || res.statusText || `HTTP ${res.status}`;
        const err = new Error(`Gemini API ${res.status} (${targetModel}): ${errMsg}`);
        err.status = res.status;
        lastErr = err;
        console.error(`[git100-ai] ${err.message}`);

        // Fail fast on hard 0-quota / billing 429s so we immediately move to the next available model
        const isHardQuota = res.status === 429 && /exceeded your current quota|billing|limit:\s*0/i.test(errMsg);

        // Retry transient capacity/rate-limit spikes with exponential backoff
        if (!isHardQuota && (res.status === 429 || res.status === 503 || res.status === 500) && attempt < maxRetries) {
          await sleep(retryDelayMs * (attempt + 1));
          continue;
        }
        throw err;
      }
      throw lastErr;
    };

    try {
      return await tryModel(model, 2);
    } catch (primaryErr) {
      const canFailover = primaryErr.isTransientNetwork || [404, 429, 500, 503].includes(primaryErr.status);
      if (!canFailover) {
        throw primaryErr;
      }
      const fallbacks = await discoverFallbackGeminiModels(apiKey, model, fetchImpl);
      for (const altModel of fallbacks) {
        try {
          return await tryModel(altModel, 1);
        } catch {
          // Try next discovered Flash model
        }
      }
      throw primaryErr;
    }
  }

  const endpoint = `${(baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '')}/chat/completions`;
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: 'You are a careful software engineer. Respond ONLY with valid JSON matching the requested schema.',
        },
        { role: 'user', content: prompt },
      ],
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`OpenAI-compatible API ${res.status}: ${data?.error?.message || res.statusText}`);
  }
  return data?.choices?.[0]?.message?.content || '';
}

async function requestAiPatch(args) {
  const text = await callAiJson(args);
  return parseStructuredAiPayload(text);
}

async function requestBacklogRefill(args) {
  const text = await callAiJson(args);
  const parsed = parseJsonObject(text);
  if (!Array.isArray(parsed?.tasks) || parsed.tasks.length === 0) {
    throw new Error('AI backlog refill did not return a non-empty tasks array.');
  }
  return parsed.tasks;
}

async function listExistingProjectModules(workspaceDir) {
  const found = [];
  for (const relDir of ['src/tools', 'src/packs/dsa']) {
    try {
      const entries = await readdir(path.join(workspaceDir, relDir));
      for (const name of entries) {
        if (name.endsWith('.mjs')) found.push(`${relDir}/${name}`);
      }
    } catch {
      // Directory may not exist in every target repo
    }
  }
  return found.sort();
}

/**
 * Reads the next pending task from roadmap/backlog.json without modifying it.
 */
export async function peekNextBacklogTask(workspaceDir, backlogRelPath = 'roadmap/backlog.json') {
  const fullPath = path.resolve(workspaceDir, backlogRelPath);
  try {
    const raw = await readFile(fullPath, 'utf8');
    const backlog = JSON.parse(raw);
    const pending = (backlog.tasks || [])
      .filter((t) => t.status === 'pending')
      .sort((a, b) => Number(a.day || 9999) - Number(b.day || 9999));
    return {
      backlogPath: fullPath,
      backlog,
      pendingCount: pending.length,
      nextTask: pending[0] || null,
    };
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { backlogPath: fullPath, backlog: null, pendingCount: 0, nextTask: null };
    }
    throw err;
  }
}

/**
 * Tier-2 Autonomous AI Task Runner for 365+ day hands-off resilience:
 *  - Auto-refills roadmap/backlog.json from roadmap/365-day-roadmap.json when pending tasks run out.
 *  - Runs the project's real verification command (`testCommand`).
 *  - Performs up to `maxRepairRetries` (default 1) self-repair attempt if tests fail, feeding exact test errors back.
 *  - Atomically rolls back modified + newly created files if verification still fails.
 */
export function createAiTaskRunner(deps = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const execImpl = deps.execImpl || execAsync;
  const execFileImpl = deps.execFileImpl || execFileAsync;
  const retryDelayMs = deps.retryDelayMs ?? 3000;
  let stickyGeminiModel = null;
  const resolveModel = (configModel, provider) =>
    provider === 'gemini' && stickyGeminiModel ? stickyGeminiModel : configModel;
  const onModelSuccess = (usedModel) => {
    stickyGeminiModel = usedModel;
  };
  const patchGenerator =
    deps.patchGenerator ||
    ((args) => requestAiPatch({ ...args, model: resolveModel(args.model, args.provider), retryDelayMs, onModelSuccess }));
  const backlogRefiller =
    deps.backlogRefiller ||
    ((args) => requestBacklogRefill({ ...args, model: resolveModel(args.model, args.provider), retryDelayMs, onModelSuccess }));

  async function refillBacklogIfPossible({ config, workspaceDir, backlogPath, backlog, dryRun = false }) {
    const roadmapRel = config.aiRunner.roadmapPath || 'roadmap/365-day-roadmap.json';
    const roadmapFull = path.resolve(workspaceDir, roadmapRel);
    let roadmapText = '';
    try {
      roadmapText = await readFile(roadmapFull, 'utf8');
    } catch {
      return null;
    }

    const existingTasks = backlog?.tasks || [];
    const maxDay = existingTasks.reduce((m, t) => Math.max(m, Number(t.day || 0)), 0);
    const existingModules = await listExistingProjectModules(workspaceDir);

    const refillPrompt = [
      'Generate the next 5 small, self-contained, zero-dependency engineering tasks for this 365-day project.',
      'Each task MUST add a brand-new standalone module file (e.g. src/tools/<slug>.mjs exporting `export const tool = defineTool(...)`) and its own dedicated test file (test/<slug>.test.mjs). Do NOT instruct editing src/index.mjs — modules in src/tools/ and src/packs/dsa/ are auto-discovered by src/node-loader.mjs.',
      `Continue day numbering starting from day ${maxDay + 1}.`,
      `Existing modules already implemented (do NOT duplicate): ${JSON.stringify(existingModules)}`,
      `Already listed task IDs (do NOT duplicate): ${JSON.stringify(existingTasks.map((t) => t.id))}`,
      `Master 365-Day Roadmap:\n${roadmapText.slice(0, 10000)}`,
      'Respond ONLY with JSON matching:',
      '{ "tasks": [{ "day": 16, "id": "day-016-slug", "pack": "core-utilities", "title": "...", "description": "...", "files": ["src/registry.mjs", "src/node-loader.mjs"], "acceptanceCriteria": ["..."], "status": "pending" }] }',
    ].join('\n\n');

    const newTasks = await backlogRefiller({
      provider: config.aiRunner.provider,
      model: config.aiRunner.model,
      apiKey: config.aiRunner.apiKey,
      baseUrl: config.aiRunner.baseUrl,
      prompt: refillPrompt,
      fetchImpl,
    });

    const sanitized = newTasks.slice(0, 5).map((t, i) => ({
      day: Number(t.day) || maxDay + i + 1,
      id: String(t.id || `day-${String(maxDay + i + 1).padStart(3, '0')}-auto`),
      pack: String(t.pack || 'core-utilities'),
      title: String(t.title || `Auto Milestone Day ${maxDay + i + 1}`),
      description: String(t.description || ''),
      files: Array.isArray(t.files) ? t.files : ['src/registry.mjs', 'src/node-loader.mjs'],
      acceptanceCriteria: Array.isArray(t.acceptanceCriteria) ? t.acceptanceCriteria : ['npm test passes'],
      status: 'pending',
    }));

    const updatedBacklog = {
      project: backlog?.project || config.targetRepo?.repo || 'Project',
      version: backlog?.version || 1,
      tasks: [...existingTasks, ...sanitized],
    };

    if (!dryRun) {
      await mkdir(path.dirname(backlogPath), { recursive: true });
      await writeFile(backlogPath, `${JSON.stringify(updatedBacklog, null, 2)}\n`, 'utf8');
    }
    return { backlog: updatedBacklog, nextTask: sanitized[0] };
  }

  async function runNextTask({ config, workspaceDir, dryRun = false, todayKey }) {
    let { backlogPath, backlog, nextTask } = await peekNextBacklogTask(workspaceDir, config.aiRunner.backlogPath);

    if (!nextTask && config.aiRunner.autoRefill !== false) {
      const refilled = await refillBacklogIfPossible({ config, workspaceDir, backlogPath, backlog, dryRun });
      if (refilled) {
        backlog = refilled.backlog;
        nextTask = refilled.nextTask;
      }
    }

    if (!nextTask) {
      return { ok: false, reason: 'backlog_empty', message: 'No pending tasks remain in roadmap backlog.' };
    }

    const referenceExamples = ['src/tools/chmod.mjs', 'test/chmod.test.mjs'];
    const contextPaths = [...new Set([...(nextTask.files || []), 'src/registry.mjs', ...referenceExamples])];
    const fileContexts = [];
    for (const rel of contextPaths) {
      const { normalized, resolvedTarget } = validateSafeEditPath(workspaceDir, rel);
      try {
        const content = await readFile(resolvedTarget, 'utf8');
        fileContexts.push({ path: normalized, content: content.slice(0, 12000) });
      } catch (err) {
        if (err.code === 'ENOENT') {
          if ((nextTask.files || []).includes(rel)) {
            fileContexts.push({ path: normalized, content: '(file does not exist yet)' });
          }
        } else {
          throw err;
        }
      }
    }

    const allowedPrefixes = config.aiRunner.allowedPathPrefixes || null;
    const basePrompt = [
      'Complete the following scoped software engineering task cleanly with zero external runtime dependencies.',
      'Create dedicated new module + test files (e.g. src/tools/<id>.mjs exporting `export const tool = defineTool(...)` and test/<id>.test.mjs). Do NOT modify src/index.mjs or package.json.',
      'Follow the exact `defineTool(...)` and `{ ok: true, output, meta }` / `{ ok: false, error }` pattern shown in the reference files, and ensure `sampleInput` works cleanly when executed.',
      ...(allowedPrefixes?.length
        ? [`Allowed directories for edits (strictly enforced — do NOT propose edits outside these prefixes): ${JSON.stringify(allowedPrefixes)}`]
        : []),
      `Task ID: ${nextTask.id} (Day ${nextTask.day})`,
      `Title: ${nextTask.title}`,
      `Description: ${nextTask.description}`,
      `Acceptance Criteria: ${JSON.stringify(nextTask.acceptanceCriteria || [])}`,
      `Test Command That Must Pass: ${config.aiRunner.testCommand}`,
      `Maximum files allowed to edit: ${config.aiRunner.maxFilesPerTask}`,
      'Existing Referenced Files (read-only context & style examples):',
      JSON.stringify(fileContexts, null, 2),
      'Respond ONLY with JSON matching:',
      '{ "commitMessage": "feat(...): ...", "summary": "short explanation", "edits": [{ "path": "relative/path", "action": "write", "content": "full file content" }] }',
    ].join('\n\n');

    const maxRetries = Math.max(0, Number(config.aiRunner.maxRepairRetries ?? 1));
    let lastErrorOutput = '';
    let lastFailureReason = 'ci_failed';
    let lastPatch = null;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const prompt =
        attempt === 0
          ? basePrompt
          : [
              basePrompt,
              `Your previous attempt failed (${lastFailureReason}). Fix the issue cleanly and return the complete corrected JSON edits.`,
              `Previous proposed edits:\n${JSON.stringify(lastPatch?.edits?.map((e) => e.path) || [])}`,
              `Failure details:\n${lastErrorOutput}`,
            ].join('\n\n');

      let patch;
      try {
        patch = await patchGenerator({
          provider: config.aiRunner.provider,
          model: config.aiRunner.model,
          apiKey: config.aiRunner.apiKey,
          baseUrl: config.aiRunner.baseUrl,
          prompt,
          fetchImpl,
        });
      } catch (genErr) {
        if (genErr instanceof SyntaxError || /AI response/i.test(genErr.message)) {
          lastFailureReason = 'invalid_ai_json';
          lastErrorOutput = genErr.message;
          if (attempt < maxRetries) {
            continue;
          }
          return {
            ok: false,
            reason: 'invalid_ai_json',
            attempts: attempt + 1,
            task: nextTask,
            message: `AI response failed JSON schema validation after ${attempt + 1} attempt(s): ${genErr.message}`,
          };
        }
        throw genErr;
      }
      lastPatch = patch;

      if (patch.edits.length > config.aiRunner.maxFilesPerTask) {
        lastFailureReason = 'too_many_files';
        lastErrorOutput = `Proposed ${patch.edits.length} file edits, exceeding limit ${config.aiRunner.maxFilesPerTask}.`;
        if (attempt < maxRetries) {
          continue;
        }
        return {
          ok: false,
          reason: 'too_many_files',
          attempts: attempt + 1,
          task: nextTask,
          message: `AI proposed ${patch.edits.length} file edits, exceeding limit ${config.aiRunner.maxFilesPerTask}.`,
        };
      }

      // Snapshot original files so any failure restores the workspace atomically
      const snapshots = [];
      try {
        for (const edit of patch.edits) {
          const { normalized, resolvedTarget } = validateSafeEditPath(workspaceDir, edit.path, allowedPrefixes);
          let existed = true;
          let previousContent = null;
          try {
            previousContent = await readFile(resolvedTarget, 'utf8');
          } catch (err) {
            if (err.code === 'ENOENT') {
              existed = false;
            } else {
              throw err;
            }
          }
          snapshots.push({ normalized, resolvedTarget, existed, previousContent });
        }
      } catch (pathErr) {
        lastFailureReason = 'disallowed_path';
        lastErrorOutput = pathErr.message;
        if (attempt < maxRetries) {
          continue;
        }
        return {
          ok: false,
          reason: 'disallowed_path',
          attempts: attempt + 1,
          task: nextTask,
          message: `AI proposed an edit to a disallowed path after ${attempt + 1} attempt(s): ${pathErr.message}`,
        };
      }

      let previousBacklogRaw = null;
      try {
        previousBacklogRaw = await readFile(backlogPath, 'utf8');
      } catch {
        previousBacklogRaw = null;
      }

      const rollback = async () => {
        for (const snap of snapshots) {
          if (snap.existed) {
            await writeFile(snap.resolvedTarget, snap.previousContent, 'utf8');
          } else {
            await rm(snap.resolvedTarget, { force: true });
          }
        }
        if (previousBacklogRaw !== null) {
          await writeFile(backlogPath, previousBacklogRaw, 'utf8').catch(() => {});
        }
      };

      try {
        for (let i = 0; i < patch.edits.length; i += 1) {
          const edit = patch.edits[i];
          const { resolvedTarget } = snapshots[i];
          if (edit.action === 'delete') {
            await rm(resolvedTarget, { force: true });
          } else {
            await mkdir(path.dirname(resolvedTarget), { recursive: true });
            await writeFile(resolvedTarget, String(edit.content ?? ''), 'utf8');
          }
        }

        if (config.aiRunner.testCommand) {
          // Strip all secrets (STREAK_PAT, GEMINI_API_KEY, TELEGRAM_BOT_TOKEN, etc.) from child test env
          const safeTestEnv = {
            PATH: process.env.PATH || '',
            HOME: process.env.HOME || '',
            TMPDIR: process.env.TMPDIR || '/tmp',
            USER: process.env.USER || '',
            LANG: process.env.LANG || 'C.UTF-8',
            NODE_ENV: 'test',
          };
          try {
            await execImpl(config.aiRunner.testCommand, { cwd: workspaceDir, env: safeTestEnv, timeout: 180000 });
          } catch (testErr) {
            lastFailureReason = 'ci_failed';
            lastErrorOutput = `${testErr.stdout || ''}\n${testErr.stderr || ''}`.trim().slice(0, 1500);
            await rollback();
            if (attempt < maxRetries) {
              continue; // Retry with exact CI error feedback
            }
            return {
              ok: false,
              reason: 'ci_failed',
              attempts: attempt + 1,
              task: nextTask,
              message: `Verification failed (${config.aiRunner.testCommand}) after ${attempt + 1} attempt(s); workspace rolled back cleanly.`,
              output: lastErrorOutput,
            };
          }
        }

        if (dryRun) {
          await rollback();
          return {
            ok: true,
            dryRun: true,
            attempts: attempt + 1,
            task: nextTask,
            commitMessage: patch.commitMessage,
            summary: patch.summary || nextTask.title,
            editedFiles: snapshots.map((s) => s.normalized),
          };
        }

        const updatedTasks = backlog.tasks.map((t) =>
          t.id === nextTask.id ? { ...t, status: 'done', completedAt: todayKey, commitMessage: patch.commitMessage } : t,
        );
        await writeFile(backlogPath, `${JSON.stringify({ ...backlog, tasks: updatedTasks }, null, 2)}\n`, 'utf8');

        const gitEnv = {
          ...process.env,
          ...(config.author.name ? { GIT_AUTHOR_NAME: config.author.name, GIT_COMMITTER_NAME: config.author.name } : {}),
          ...(config.author.email
            ? { GIT_AUTHOR_EMAIL: config.author.email, GIT_COMMITTER_EMAIL: config.author.email }
            : {}),
        };

        const pathsToStage = [...snapshots.map((s) => s.normalized), path.relative(workspaceDir, backlogPath)];
        await execFileImpl('git', ['add', '--', ...pathsToStage], { cwd: workspaceDir, env: gitEnv });
        await execFileImpl('git', ['commit', '-m', patch.commitMessage], { cwd: workspaceDir, env: gitEnv });
        try {
          await execFileImpl('git', ['push', 'origin', config.targetRepo.defaultBranch], { cwd: workspaceDir, env: gitEnv });
        } catch (pushErr) {
          // Handle rare concurrent push on target repo cleanly before giving up
          await execFileImpl('git', ['pull', '--rebase', 'origin', config.targetRepo.defaultBranch], {
            cwd: workspaceDir,
            env: gitEnv,
          });
          await execFileImpl('git', ['push', 'origin', config.targetRepo.defaultBranch], { cwd: workspaceDir, env: gitEnv });
        }

        return {
          ok: true,
          dryRun: false,
          attempts: attempt + 1,
          task: nextTask,
          commitMessage: patch.commitMessage,
          summary: patch.summary || nextTask.title,
          editedFiles: snapshots.map((s) => s.normalized),
        };
      } catch (err) {
        await rollback();
        throw err;
      }
    }

    return { ok: false, reason: lastFailureReason, task: nextTask, message: 'AI task runner exhausted retries.' };
  }

  /**
   * Builds a clean milestone branch name from a backlog task (e.g. milestone/day-016-number-base).
   */
  function buildMilestoneBranchName(task) {
    const padded = String(Number(task.day || 0)).padStart(3, '0');
    const rawSlug = String(task.id || task.title || 'task')
      .replace(/^day-\d+-?/i, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 36);
    return `milestone/day-${padded}-${rawSlug || 'milestone'}`;
  }

  /**
   * Autonomous PR Queue Auto-Loader:
   * When the `git100-ready` PR queue runs empty (or when `force` is set), generates up to `count`
   * verified, zero-conflict milestone branches off `main` using Gemini AI + secret-stripped `npm test`,
   * opens Pull Requests labeled `git100-ready`, updates `roadmap/backlog.json` as `github-actions[bot]`,
   * and notifies Telegram with the exact reloaded batch summary.
   */
  async function refillPrQueue({
    config,
    workspaceDir,
    github,
    notifier = null,
    count = config.prQueue?.autoRefillBatchSize || 5,
    force = false,
    dryRun = false,
    todayKey = new Date().toISOString().slice(0, 10),
  }) {
    const owner = config.targetRepo.owner;
    const repo = config.targetRepo.repo;
    const defaultBranch = config.targetRepo.defaultBranch || 'main';
    const label = config.prQueue?.label || 'git100-ready';

    const existingPrs = await github.listQueuedMilestonePRs({
      owner,
      repo,
      label,
      defaultBranch,
      allowedAuthor: config.username,
      sameRepoOnly: true,
    });

    if (existingPrs.length > 0 && !force) {
      return {
        ok: true,
        action: 'skipped_queue_not_empty',
        openCount: existingPrs.length,
        openedPrs: [],
        failedTasks: [],
        message: `PR queue already has ${existingPrs.length} open "${label}" PR(s). Skipping AI PR refill.`,
      };
    }

    const targetCount = Math.max(1, Math.min(10, Number(count) || 5));
    let { backlogPath, backlog } = await peekNextBacklogTask(workspaceDir, config.aiRunner.backlogPath);
    if (!backlog) {
      backlog = { project: repo, version: 1, tasks: [] };
    }

    // Keep PR branches strictly zero-conflict (never allow editing roadmap/ inside a PR branch)
    const configuredAllow = Array.isArray(config.aiRunner.allowedPathPrefixes)
      ? config.aiRunner.allowedPathPrefixes
      : ['src/tools/', 'src/packs/dsa/', 'test/'];
    const prAllowedPrefixes = configuredAllow.filter((p) => !/^roadmap\/?$/i.test(String(p).trim()));
    const prConfig = {
      ...config,
      aiRunner: {
        ...config.aiRunner,
        allowedPathPrefixes: prAllowedPrefixes.length > 0 ? prAllowedPrefixes : ['src/tools/', 'src/packs/dsa/', 'test/'],
      },
    };

    const existingBranches = new Set(existingPrs.map((p) => p.branch).filter(Boolean));
    const attemptedIds = new Set();
    const openedPrs = [];
    const failedTasks = [];
    let backlogChanged = false;

    const gitEnv = {
      ...process.env,
      ...(config.author?.name ? { GIT_AUTHOR_NAME: config.author.name, GIT_COMMITTER_NAME: config.author.name } : {}),
      ...(config.author?.email
        ? { GIT_AUTHOR_EMAIL: config.author.email, GIT_COMMITTER_EMAIL: config.author.email }
        : {}),
    };

    let baseRef = defaultBranch;
    if (!dryRun) {
      try {
        await execFileImpl('git', ['fetch', 'origin', defaultBranch], { cwd: workspaceDir, env: gitEnv });
        baseRef = `origin/${defaultBranch}`;
      } catch {
        baseRef = defaultBranch;
      }
    }

    const pickNextCandidate = () =>
      (backlog.tasks || [])
        .filter((t) => t.status === 'pending' && !attemptedIds.has(t.id))
        .sort((a, b) => Number(a.day || 9999) - Number(b.day || 9999))[0] || null;

    for (let slot = 0; slot < targetCount; slot += 1) {
      let task = pickNextCandidate();
      if (!task && config.aiRunner.autoRefill !== false) {
        const refilled = await refillBacklogIfPossible({
          config: prConfig,
          workspaceDir,
          backlogPath,
          backlog,
          dryRun,
        });
        if (refilled) {
          backlog = refilled.backlog;
          backlogChanged = true;
          task = pickNextCandidate();
        }
      }

      if (!task) break;
      attemptedIds.add(task.id);

      const branch = buildMilestoneBranchName(task);
      if (existingBranches.has(branch)) {
        continue;
      }

      const paddedDay = String(Number(task.day || 0)).padStart(3, '0');
      const prTitle = `[Day ${paddedDay}] ${task.title}`;

      if (!dryRun) {
        await execFileImpl('git', ['checkout', '-B', branch, baseRef], { cwd: workspaceDir, env: gitEnv });
      }

      // Generate & verify patch strictly against task (without touching main or backlog.json)
      const referenceExamples = ['src/tools/chmod.mjs', 'test/chmod.test.mjs'];
      const contextPaths = [...new Set([...(task.files || []), 'src/registry.mjs', ...referenceExamples])];
      const fileContexts = [];
      for (const rel of contextPaths) {
        const { normalized, resolvedTarget } = validateSafeEditPath(workspaceDir, rel);
        try {
          const content = await readFile(resolvedTarget, 'utf8');
          fileContexts.push({ path: normalized, content: content.slice(0, 12000) });
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
      }

      const basePrompt = [
        'Complete the following scoped software engineering task cleanly with zero external runtime dependencies.',
        'Create ONLY dedicated new module + test files (e.g. src/tools/<id>.mjs exporting `export const tool = defineTool(...)` and test/<id>.test.mjs). Do NOT modify src/index.mjs, package.json, or roadmap/backlog.json.',
        'Follow the exact `defineTool(...)` and `{ ok: true, output, meta }` / `{ ok: false, error }` pattern shown in the reference files, and ensure `sampleInput` works cleanly when executed.',
        `Allowed directories for edits (strictly enforced): ${JSON.stringify(prConfig.aiRunner.allowedPathPrefixes)}`,
        `Task ID: ${task.id} (Day ${task.day})`,
        `Title: ${task.title}`,
        `Description: ${task.description}`,
        `Acceptance Criteria: ${JSON.stringify(task.acceptanceCriteria || [])}`,
        `Test Command That Must Pass: ${prConfig.aiRunner.testCommand}`,
        `Maximum files allowed to edit: ${prConfig.aiRunner.maxFilesPerTask}`,
        'Existing Referenced Files (read-only context & style examples):',
        JSON.stringify(fileContexts, null, 2),
        'Respond ONLY with JSON matching:',
        '{ "commitMessage": "feat(...): ...", "summary": "short explanation", "edits": [{ "path": "relative/path", "action": "write", "content": "full file content" }] }',
      ].join('\n\n');

      const maxRetries = Math.max(0, Number(prConfig.aiRunner.maxRepairRetries ?? 2));
      let lastErrorOutput = '';
      let lastFailureReason = 'ci_failed';
      let lastPatch = null;
      let taskSucceeded = false;

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        const prompt =
          attempt === 0
            ? basePrompt
            : [
                basePrompt,
                `Your previous attempt failed (${lastFailureReason}). Fix the issue cleanly and return the complete corrected JSON edits.`,
                `Previous proposed edits:\n${JSON.stringify(lastPatch?.edits?.map((e) => e.path) || [])}`,
                `Failure details:\n${lastErrorOutput}`,
              ].join('\n\n');

        let patch;
        try {
          patch = await patchGenerator({
            provider: prConfig.aiRunner.provider,
            model: prConfig.aiRunner.model,
            apiKey: prConfig.aiRunner.apiKey,
            baseUrl: prConfig.aiRunner.baseUrl,
            prompt,
            fetchImpl,
          });
        } catch (genErr) {
          lastFailureReason = genErr instanceof SyntaxError || /AI response/i.test(genErr.message) ? 'invalid_ai_json' : 'ai_api_error';
          lastErrorOutput = genErr.message;
          if (lastFailureReason === 'invalid_ai_json' && attempt < maxRetries) {
            continue;
          }
          break;
        }
        lastPatch = patch;

        if (patch.edits.length > prConfig.aiRunner.maxFilesPerTask) {
          lastFailureReason = 'too_many_files';
          lastErrorOutput = `Proposed ${patch.edits.length} file edits, exceeding limit ${prConfig.aiRunner.maxFilesPerTask}.`;
          if (attempt < maxRetries) continue;
          break;
        }

        const snapshots = [];
        try {
          for (const edit of patch.edits) {
            const { normalized, resolvedTarget } = validateSafeEditPath(
              workspaceDir,
              edit.path,
              prConfig.aiRunner.allowedPathPrefixes,
            );
            let existed = true;
            let previousContent = null;
            try {
              previousContent = await readFile(resolvedTarget, 'utf8');
            } catch (err) {
              if (err.code === 'ENOENT') existed = false;
              else throw err;
            }
            snapshots.push({ normalized, resolvedTarget, existed, previousContent });
          }
        } catch (pathErr) {
          lastFailureReason = 'disallowed_path';
          lastErrorOutput = pathErr.message;
          if (attempt < maxRetries) continue;
          break;
        }

        const rollback = async () => {
          for (const snap of snapshots) {
            if (snap.existed) await writeFile(snap.resolvedTarget, snap.previousContent, 'utf8');
            else await rm(snap.resolvedTarget, { force: true });
          }
        };

        try {
          for (let i = 0; i < patch.edits.length; i += 1) {
            const edit = patch.edits[i];
            const { resolvedTarget } = snapshots[i];
            if (edit.action === 'delete') {
              await rm(resolvedTarget, { force: true });
            } else {
              await mkdir(path.dirname(resolvedTarget), { recursive: true });
              await writeFile(resolvedTarget, String(edit.content ?? ''), 'utf8');
            }
          }

          if (prConfig.aiRunner.testCommand) {
            const safeTestEnv = {
              PATH: process.env.PATH || '',
              HOME: process.env.HOME || '',
              TMPDIR: process.env.TMPDIR || '/tmp',
              USER: process.env.USER || '',
              LANG: process.env.LANG || 'C.UTF-8',
              NODE_ENV: 'test',
            };
            try {
              await execImpl(prConfig.aiRunner.testCommand, { cwd: workspaceDir, env: safeTestEnv, timeout: 180000 });
            } catch (testErr) {
              lastFailureReason = 'ci_failed';
              lastErrorOutput = `${testErr.stdout || ''}\n${testErr.stderr || ''}`.trim().slice(0, 1500);
              await rollback();
              if (attempt < maxRetries) continue;
              break;
            }
          }

          if (dryRun) {
            await rollback();
            openedPrs.push({
              dryRun: true,
              day: task.day,
              taskId: task.id,
              branch,
              title: prTitle,
              commitMessage: patch.commitMessage,
              editedFiles: snapshots.map((s) => s.normalized),
              attempts: attempt + 1,
            });
            taskSucceeded = true;
            break;
          }

          const pathsToStage = snapshots.map((s) => s.normalized);
          await execFileImpl('git', ['add', '--', ...pathsToStage], { cwd: workspaceDir, env: gitEnv });
          await execFileImpl('git', ['commit', '-m', patch.commitMessage], { cwd: workspaceDir, env: gitEnv });
          await execFileImpl('git', ['push', '-f', '-u', 'origin', branch], { cwd: workspaceDir, env: gitEnv });

          const prBody = [
            `Auto-generated zero-conflict milestone PR for **Day ${task.day}/${config.targetDays}** (\`${task.id}\`).`,
            '',
            `Summary: ${patch.summary || task.title}`,
            `Files: ${pathsToStage.map((f) => `\`${f}\``).join(', ')}`,
            '',
            `Verified locally via \`${prConfig.aiRunner.testCommand}\` and labeled \`${label}\` for Git100 auto-merge once GitHub Actions CI passes.`,
          ].join('\n');

          const created = await github.createPullRequest({
            owner,
            repo,
            title: prTitle,
            head: branch,
            base: defaultBranch,
            body: prBody,
            labels: [label],
          });

          backlog = {
            ...backlog,
            tasks: backlog.tasks.map((t) =>
              t.id === task.id
                ? { ...t, status: 'queued_pr', prNumber: created.number, branch, queuedAt: todayKey }
                : t,
            ),
          };
          backlogChanged = true;
          existingBranches.add(branch);

          openedPrs.push({
            dryRun: false,
            number: created.number,
            htmlUrl: created.htmlUrl,
            day: task.day,
            taskId: task.id,
            branch,
            title: prTitle,
            commitMessage: patch.commitMessage,
            editedFiles: pathsToStage,
            attempts: attempt + 1,
          });
          taskSucceeded = true;
          break;
        } catch (err) {
          await rollback();
          lastFailureReason = 'git_or_pr_error';
          lastErrorOutput = err.message;
          break;
        }
      }

      if (!dryRun) {
        await execFileImpl('git', ['checkout', defaultBranch], { cwd: workspaceDir, env: gitEnv }).catch(() => {});
      }

      if (!taskSucceeded) {
        failedTasks.push({
          day: task.day,
          taskId: task.id,
          title: task.title,
          reason: lastFailureReason,
          message: lastErrorOutput,
        });
      }
    }

    // Persist updated roadmap/backlog.json on defaultBranch as github-actions[bot] (never inflates personal commits)
    if (!dryRun && backlogChanged) {
      const botGitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'github-actions[bot]',
        GIT_AUTHOR_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
        GIT_COMMITTER_NAME: 'github-actions[bot]',
        GIT_COMMITTER_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
      };
      await execFileImpl('git', ['checkout', defaultBranch], { cwd: workspaceDir, env: botGitEnv });
      await writeFile(backlogPath, `${JSON.stringify(backlog, null, 2)}\n`, 'utf8');
      await execFileImpl('git', ['add', '--', path.relative(workspaceDir, backlogPath)], {
        cwd: workspaceDir,
        env: botGitEnv,
      });
      await execFileImpl('git', ['commit', '-m', `chore(roadmap): queue ${openedPrs.length} AI-generated milestone PR(s)`], {
        cwd: workspaceDir,
        env: botGitEnv,
      });
      try {
        await execFileImpl('git', ['push', 'origin', defaultBranch], { cwd: workspaceDir, env: botGitEnv });
      } catch {
        await execFileImpl('git', ['pull', '--rebase', 'origin', defaultBranch], { cwd: workspaceDir, env: botGitEnv });
        await execFileImpl('git', ['push', 'origin', defaultBranch], { cwd: workspaceDir, env: botGitEnv });
      }
    }

    const repoUrl = `https://github.com/${owner}/${repo}`;
    if (notifier) {
      if (openedPrs.length > 0) {
        const prSummary = openedPrs
          .map((p) => (p.dryRun ? `Day ${p.day} (${p.branch})` : `#${p.number} Day ${p.day}`))
          .join(', ');
        const failNote = failedTasks.length
          ? ` (${failedTasks.length} task(s) failed and were skipped: ${failedTasks.map((f) => `${f.taskId}:${f.reason}`).join(', ')}.)`
          : '';
        await notifier.send({
          title: `${dryRun ? '[DRY RUN] ' : ''}Git100 AI Reloaded PR Queue (${openedPrs.length} PRs)`,
          message: `${dryRun ? 'Verified' : 'Opened'} ${openedPrs.length} zero-conflict PR(s) labeled "${label}" in ${owner}/${repo}: ${prSummary}.${failNote}`,
          priority: failedTasks.length ? 'high' : 'default',
          tags: ['robot'],
          clickUrl: `${repoUrl}/pulls`,
        });
      } else if (failedTasks.length > 0) {
        await notifier.send({
          title: 'Git100 PR Queue Refill Failed — Manual Check Needed',
          message: `AI PR queue auto-refill could not open any PRs (${failedTasks.map((f) => `${f.taskId}:${f.reason}`).join('; ')}). Tier-2 direct fallback remains active as backup.`,
          priority: 'urgent',
          tags: ['rotating_light'],
          clickUrl: `${repoUrl}/pulls`,
        });
      }
    }

    return {
      ok: openedPrs.length > 0 || failedTasks.length === 0,
      action: openedPrs.length > 0 ? 'refilled_pr_queue' : failedTasks.length > 0 ? 'refill_failed' : 'backlog_empty',
      dryRun,
      openedPrs,
      failedTasks,
      totalQueuedNow: existingPrs.length + openedPrs.length,
    };
  }

  return { runNextTask, refillPrQueue };
}
