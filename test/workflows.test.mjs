import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

test('GitHub Actions workflows never reference secrets.* directly inside if: expressions', async () => {
  const dir = path.resolve(process.cwd(), '.github', 'workflows');
  const files = (await readdir(dir)).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'));
  assert.ok(files.length >= 4);

  for (const file of files) {
    const content = await readFile(path.join(dir, file), 'utf8');
    const lines = content.split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (/^\s*if\s*:/.test(line)) {
        assert.doesNotMatch(
          line,
          /\bsecrets\./,
          `${file}:${idx + 1} references secrets.* inside an if: expression, which GitHub Actions rejects at parse time`,
        );
      }
    });
  }
});

function extractCronMinutes(yamlContent) {
  const matches = [...yamlContent.matchAll(/^\s*-\s*cron:\s*'(\d+)\s+(\d+)\s+\*\s+\*\s+\*'/gm)];
  return matches.map((m) => Number(m[2]) * 60 + Number(m[1])).sort((a, b) => a - b);
}

function maxWrapAroundGapMinutes(sortedMinutes) {
  let maxGap = 0;
  for (let i = 1; i < sortedMinutes.length; i += 1) {
    maxGap = Math.max(maxGap, sortedMinutes[i] - sortedMinutes[i - 1]);
  }
  maxGap = Math.max(maxGap, 1440 - sortedMinutes.at(-1) + sortedMinutes[0]);
  return maxGap;
}

test('daily-reminder.yml checks out target-project, forwards GIT100_AI_ENABLED, and has <= 120m lag-proof cron spacing', async () => {
  const content = await readFile(path.resolve(process.cwd(), '.github', 'workflows', 'daily-reminder.yml'), 'utf8');
  assert.match(content, /path:\s*target-project/);
  assert.match(content, /GIT100_AI_ENABLED:\s*\$\{\{\s*vars\.GIT100_AI_ENABLED\s*\}\}/);
  assert.match(content, /--workspace=\.\.\/target-project/);
  assert.match(content, /id:\s*schedule_guard/);
  assert.match(content, /-lt 840.*-gt 965/);
  const mins = extractCronMinutes(content);
  assert.ok(mins.length >= 12);
  assert.ok(maxWrapAroundGapMinutes(mins) <= 120, `Reminder wrap-around cron gap must be <= 120m, got ${maxWrapAroundGapMinutes(mins)}m`);
});

test('daily-fallback.yml includes lag-proof <= 90m 24h cron grid, 21:30-23:55 IST guard, and lockfile-aware npm install', async () => {
  const content = await readFile(path.resolve(process.cwd(), '.github', 'workflows', 'daily-fallback.yml'), 'utf8');
  const mins = extractCronMinutes(content);
  assert.ok(mins.length >= 16, `Expected >= 16 staggered crons for 24h lag immunity, got ${mins.length}`);
  assert.ok(maxWrapAroundGapMinutes(mins) <= 90, `Fallback wrap-around cron gap must be <= 90m, got ${maxWrapAroundGapMinutes(mins)}m`);
  assert.match(content, /id:\s*schedule_guard/);
  assert.match(content, /-lt 960.*-gt 1105/);
  assert.match(content, /if \[ -f package-lock\.json \]/);
  assert.match(content, /STREAK_AUTHOR_EMAIL:\s*\$\{\{\s*secrets\.STREAK_AUTHOR_EMAIL\s*\|\|\s*vars\.STREAK_AUTHOR_EMAIL\s*\}\}/);
});

test('refill-pr-queue.yml runs refill-prs with full target checkout and author email fallback', async () => {
  const content = await readFile(path.resolve(process.cwd(), '.github', 'workflows', 'refill-pr-queue.yml'), 'utf8');
  assert.match(content, /fetch-depth:\s*0/);
  assert.match(content, /node \.\/bin\/git100\.mjs refill-prs/);
  assert.match(content, /STREAK_AUTHOR_EMAIL:\s*\$\{\{\s*secrets\.STREAK_AUTHOR_EMAIL\s*\|\|\s*vars\.STREAK_AUTHOR_EMAIL\s*\}\}/);
});
