import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_CONFIG = {
  username: '',
  targetRepo: {
    owner: '',
    repo: '',
    defaultBranch: 'main',
  },
  targetDays: 365,
  timezone: 'Asia/Colombo',
  schedule: {
    reminderLocalTime: '20:17',
    fallbackLocalTime: '22:17',
    backupLocalTime: '23:02',
  },
  author: {
    name: '',
    email: '',
  },
  prQueue: {
    enabled: true,
    label: 'git100-ready',
    requireCiGreen: true,
    requireAtLeastOneCheck: false,
    lowWaterMark: 5,
    mergeMethod: 'squash',
    autoRefill: true,
    autoRefillBatchSize: 5,
  },
  aiRunner: {
    enabled: false,
    provider: 'gemini',
    model: 'gemini-3.8-flash',
    backlogPath: 'roadmap/backlog.json',
    roadmapPath: 'roadmap/365-day-roadmap.json',
    testCommand: 'npm test',
    maxFilesPerTask: 4,
    maxRepairRetries: 1,
    autoRefill: true,
    allowedPathPrefixes: ['src/', 'test/', 'roadmap/'],
  },
  reminders: {
    ntfyUrl: 'https://ntfy.sh',
    ntfyTopic: '',
    telegramChatId: '',
    webhookUrl: '',
    macosDesktop: true,
  },
};

function parseBool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function parseIntOr(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseCsvList(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const items = String(value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : fallback;
}

/**
 * Loads git100.config.json and applies environment overrides.
 * @param {{ configPath?: string, cwd?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export async function loadConfig(options = {}) {
  const cwd = options.cwd || process.cwd();
  const env = options.env || process.env;
  const configPath = path.resolve(cwd, options.configPath || env.GIT100_CONFIG || 'git100.config.json');

  let raw = {};
  try {
    const text = await readFile(configPath, 'utf8');
    raw = JSON.parse(text);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new Error(`Failed to parse config at ${configPath}: ${err.message}`);
    }
  }

  // Allow GITHUB_REPOSITORY ("owner/repo") fallback inside GitHub Actions
  const [ghOwner = '', ghRepo = ''] = (env.GITHUB_REPOSITORY || '').split('/');

  const username = env.GIT100_USERNAME || raw.username || env.GITHUB_ACTOR || ghOwner || '';
  const targetOwner = env.GIT100_TARGET_OWNER || raw.targetRepo?.owner || username || ghOwner;
  const targetRepoName = env.GIT100_TARGET_REPO || raw.targetRepo?.repo || ghRepo;

  const config = {
    configPath,
    cwd,
    username,
    token: env.STREAK_PAT || env.GIT100_GITHUB_TOKEN || env.GITHUB_TOKEN || '',
    engineRepo: {
      owner: env.GIT100_ENGINE_OWNER || ghOwner || username,
      repo: env.GIT100_ENGINE_REPO || ghRepo || 'Git100',
      defaultBranch: env.GIT100_ENGINE_BRANCH || 'main',
    },
    targetRepo: {
      owner: targetOwner,
      repo: targetRepoName,
      defaultBranch: env.GIT100_TARGET_BRANCH || raw.targetRepo?.defaultBranch || DEFAULT_CONFIG.targetRepo.defaultBranch,
    },
    targetDays: parseIntOr(env.GIT100_TARGET_DAYS, raw.targetDays ?? DEFAULT_CONFIG.targetDays),
    timezone: env.GIT100_TIMEZONE || raw.timezone || DEFAULT_CONFIG.timezone,
    schedule: {
      ...DEFAULT_CONFIG.schedule,
      ...(raw.schedule || {}),
    },
    author: {
      name: env.STREAK_AUTHOR_NAME || raw.author?.name || username,
      email: env.STREAK_AUTHOR_EMAIL || raw.author?.email || '',
    },
    prQueue: {
      ...DEFAULT_CONFIG.prQueue,
      ...(raw.prQueue || {}),
      enabled: parseBool(env.GIT100_PR_QUEUE_ENABLED, raw.prQueue?.enabled ?? DEFAULT_CONFIG.prQueue.enabled),
      label: env.GIT100_PR_LABEL || raw.prQueue?.label || DEFAULT_CONFIG.prQueue.label,
      requireCiGreen: parseBool(
        env.GIT100_REQUIRE_CI_GREEN,
        raw.prQueue?.requireCiGreen ?? DEFAULT_CONFIG.prQueue.requireCiGreen,
      ),
      requireAtLeastOneCheck: parseBool(
        env.GIT100_REQUIRE_AT_LEAST_ONE_CHECK,
        raw.prQueue?.requireAtLeastOneCheck ?? DEFAULT_CONFIG.prQueue.requireAtLeastOneCheck,
      ),
      lowWaterMark: parseIntOr(
        env.GIT100_QUEUE_LOW_WATER,
        raw.prQueue?.lowWaterMark ?? DEFAULT_CONFIG.prQueue.lowWaterMark,
      ),
      autoRefill: parseBool(
        env.GIT100_PR_AUTO_REFILL,
        raw.prQueue?.autoRefill ?? DEFAULT_CONFIG.prQueue.autoRefill,
      ),
      autoRefillBatchSize: parseIntOr(
        env.GIT100_PR_REFILL_BATCH,
        raw.prQueue?.autoRefillBatchSize ?? DEFAULT_CONFIG.prQueue.autoRefillBatchSize,
      ),
    },
    aiRunner: {
      ...DEFAULT_CONFIG.aiRunner,
      ...(raw.aiRunner || {}),
      enabled: parseBool(env.GIT100_AI_ENABLED, raw.aiRunner?.enabled ?? DEFAULT_CONFIG.aiRunner.enabled),
      provider: env.GIT100_AI_PROVIDER || raw.aiRunner?.provider || DEFAULT_CONFIG.aiRunner.provider,
      model: env.GIT100_AI_MODEL || raw.aiRunner?.model || DEFAULT_CONFIG.aiRunner.model,
      backlogPath: env.GIT100_BACKLOG_PATH || raw.aiRunner?.backlogPath || DEFAULT_CONFIG.aiRunner.backlogPath,
      testCommand: env.GIT100_TEST_COMMAND || raw.aiRunner?.testCommand || DEFAULT_CONFIG.aiRunner.testCommand,
      allowedPathPrefixes: parseCsvList(
        env.GIT100_AI_ALLOWED_PATHS,
        Array.isArray(raw.aiRunner?.allowedPathPrefixes)
          ? raw.aiRunner.allowedPathPrefixes
          : DEFAULT_CONFIG.aiRunner.allowedPathPrefixes,
      ),
      apiKey: env.GEMINI_API_KEY || env.OPENAI_API_KEY || '',
      baseUrl: env.OPENAI_BASE_URL || '',
    },
    reminders: {
      ...DEFAULT_CONFIG.reminders,
      ...(raw.reminders || {}),
      ntfyUrl: env.NTFY_URL || raw.reminders?.ntfyUrl || DEFAULT_CONFIG.reminders.ntfyUrl,
      ntfyTopic: env.NTFY_TOPIC || raw.reminders?.ntfyTopic || '',
      telegramBotToken: env.TELEGRAM_BOT_TOKEN || '',
      telegramChatId: env.TELEGRAM_CHAT_ID || raw.reminders?.telegramChatId || '',
      webhookUrl: env.WEBHOOK_URL || raw.reminders?.webhookUrl || '',
      macosDesktop: parseBool(
        env.GIT100_MACOS_DESKTOP,
        raw.reminders?.macosDesktop ?? DEFAULT_CONFIG.reminders.macosDesktop,
      ),
    },
  };

  return config;
}

/**
 * Validates required fields before talking to GitHub.
 * @param {object} config
 */
export function validateConfig(config) {
  const errors = [];
  if (!config.username) errors.push('Missing GitHub username (set `username` in git100.config.json or GIT100_USERNAME).');
  if (!config.token) errors.push('Missing GitHub token (set STREAK_PAT or GITHUB_TOKEN).');
  if (!config.targetRepo.owner || !config.targetRepo.repo) {
    errors.push('Missing targetRepo.owner or targetRepo.repo.');
  }
  if (config.targetRepo.repo === 'YOUR_REAL_PROJECT_REPO') {
    errors.push('targetRepo.repo is still set to placeholder YOUR_REAL_PROJECT_REPO. Update git100.config.json or run `git100 init-target`.');
  }
  if (config.targetDays < 1 || config.targetDays > 3650) {
    errors.push('targetDays must be between 1 and 3650.');
  }
  return errors;
}

export async function readStreakState(statePath) {
  try {
    const raw = await readFile(statePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return {
        targetDays: 365,
        startedAt: null,
        lastRunAt: null,
        lastAction: null,
        lastShippedDate: null,
        totalAutomatedShips: 0,
        history: [],
      };
    }
    throw err;
  }
}

export async function writeStreakState(statePath, state) {
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}
