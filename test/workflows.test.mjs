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
