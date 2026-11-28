import { execFile, exec } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const FORBIDDEN_PATH_PREFIXES = ['.git/', '.github/workflows/', '.env'];

/**
 * Validates that a model-proposed file path stays strictly within workspaceDir
 * and does not touch sensitive workflow, git, or secret files.
 */
export function validateSafeEditPath(workspaceDir, relativePath) {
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

/**
 * Calls Gemini or an OpenAI-compatible endpoint to produce a strictly scoped JSON patch.
 */
async function requestAiPatch({ provider, model, apiKey, baseUrl, prompt, fetchImpl }) {
  if (!apiKey) {
    throw new Error(`AI runner enabled (${provider}), but GEMINI_API_KEY / OPENAI_API_KEY is not set.`);
  }

  if (provider === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json',
        },
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(`Gemini API ${res.status}: ${data?.error?.message || res.statusText}`);
    }
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    return parseStructuredAiPayload(text);
  }

  // OpenAI-compatible Chat Completions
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
  const text = data?.choices?.[0]?.message?.content;
  return parseStructuredAiPayload(text);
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
 * Tier-2 Autonomous AI Task Runner.
 * Generates a real code change for the next pending backlog item, executes the project's
 * real verification command (`testCommand`), and rolls back cleanly if tests fail.
 */
export function createAiTaskRunner(deps = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const execImpl = deps.execImpl || execAsync;
  const execFileImpl = deps.execFileImpl || execFileAsync;
  const patchGenerator = deps.patchGenerator || requestAiPatch;

  async function runNextTask({ config, workspaceDir, dryRun = false, todayKey }) {
    const { backlogPath, backlog, nextTask } = await peekNextBacklogTask(workspaceDir, config.aiRunner.backlogPath);
    if (!nextTask) {
      return { ok: false, reason: 'backlog_empty', message: 'No pending tasks remain in roadmap backlog.' };
    }

    // Gather scoped context for files referenced by the task
    const fileContexts = [];
    for (const rel of nextTask.files || []) {
      const { normalized, resolvedTarget } = validateSafeEditPath(workspaceDir, rel);
      try {
        const content = await readFile(resolvedTarget, 'utf8');
        fileContexts.push({ path: normalized, content: content.slice(0, 12000) });
      } catch (err) {
        if (err.code === 'ENOENT') {
          fileContexts.push({ path: normalized, content: '(file does not exist yet)' });
        } else {
          throw err;
        }
      }
    }

    const prompt = [
      'Complete the following scoped software engineering task cleanly and minimally.',
      `Task ID: ${nextTask.id} (Day ${nextTask.day})`,
      `Title: ${nextTask.title}`,
      `Description: ${nextTask.description}`,
      `Acceptance Criteria: ${JSON.stringify(nextTask.acceptanceCriteria || [])}`,
      `Test Command That Must Pass: ${config.aiRunner.testCommand}`,
      `Maximum files allowed to edit: ${config.aiRunner.maxFilesPerTask}`,
      'Existing Referenced Files:',
      JSON.stringify(fileContexts, null, 2),
      'Respond ONLY with JSON matching:',
      '{ "commitMessage": "feat(...): ...", "summary": "short explanation", "edits": [{ "path": "relative/path", "action": "write", "content": "full file content" }] }',
    ].join('\n\n');

    const patch = await patchGenerator({
      provider: config.aiRunner.provider,
      model: config.aiRunner.model,
      apiKey: config.aiRunner.apiKey,
      baseUrl: config.aiRunner.baseUrl,
      prompt,
      fetchImpl,
    });

    if (patch.edits.length > config.aiRunner.maxFilesPerTask) {
      return {
        ok: false,
        reason: 'too_many_files',
        task: nextTask,
        message: `AI proposed ${patch.edits.length} file edits, exceeding limit ${config.aiRunner.maxFilesPerTask}.`,
      };
    }

    // Snapshot original files so any CI failure restores the workspace atomically
    const snapshots = [];
    for (const edit of patch.edits) {
      const { normalized, resolvedTarget } = validateSafeEditPath(workspaceDir, edit.path);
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

    const rollback = async () => {
      for (const snap of snapshots) {
        if (snap.existed) {
          await writeFile(snap.resolvedTarget, snap.previousContent, 'utf8');
        } else {
          await rm(snap.resolvedTarget, { force: true });
        }
      }
    };

    try {
      // Apply proposed file edits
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

      // Run strict CI verification gate (build/lint/tests)
      if (config.aiRunner.testCommand) {
        try {
          await execImpl(config.aiRunner.testCommand, { cwd: workspaceDir, timeout: 180000 });
        } catch (testErr) {
          await rollback();
          return {
            ok: false,
            reason: 'ci_failed',
            task: nextTask,
            message: `Verification failed (${config.aiRunner.testCommand}); workspace rolled back cleanly.`,
            output: `${testErr.stdout || ''}\n${testErr.stderr || ''}`.trim().slice(0, 1500),
          };
        }
      }

      if (dryRun) {
        await rollback();
        return {
          ok: true,
          dryRun: true,
          task: nextTask,
          commitMessage: patch.commitMessage,
          summary: patch.summary || nextTask.title,
          editedFiles: snapshots.map((s) => s.normalized),
        };
      }

      // Mark task completed in backlog
      const updatedTasks = backlog.tasks.map((t) =>
        t.id === nextTask.id ? { ...t, status: 'done', completedAt: todayKey, commitMessage: patch.commitMessage } : t,
      );
      await writeFile(backlogPath, `${JSON.stringify({ ...backlog, tasks: updatedTasks }, null, 2)}\n`, 'utf8');

      // Stage, commit with verified author identity, and push to defaultBranch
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
      await execFileImpl('git', ['push', 'origin', config.targetRepo.defaultBranch], { cwd: workspaceDir, env: gitEnv });

      return {
        ok: true,
        dryRun: false,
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

  return { runNextTask };
}
