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

test('daily-reminder.yml checks out target-project and forwards GIT100_AI_ENABLED', async () => {
  const content = await readFile(path.resolve(process.cwd(), '.github', 'workflows', 'daily-reminder.yml'), 'utf8');
  assert.match(content, /path:\s*target-project/);
  assert.match(content, /GIT100_AI_ENABLED:\s*\$\{\{\s*vars\.GIT100_AI_ENABLED\s*\}\}/);
  assert.match(content, /--workspace=\.\.\/target-project/);
});

test('daily-fallback.yml includes lag-proof 24h cron grid, 21:30-23:55 IST guard, and lockfile-aware npm install', async () => {
  const content = await readFile(path.resolve(process.cwd(), '.github', 'workflows', 'daily-fallback.yml'), 'utf8');
  const cronCount = (content.match(/^\s*-\s*cron:/gm) || []).length;
  assert.ok(cronCount >= 12, `Expected >= 12 staggered crons for 24h lag immunity, got ${cronCount}`);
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
