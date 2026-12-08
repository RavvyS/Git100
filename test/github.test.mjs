import test from 'node:test';
import assert from 'node:assert/strict';

import { createGitHubClient } from '../src/github.mjs';

test('getContributionSnapshot reads exact todayKey from contributionCalendar without bleeding yesterday UTC commits', async () => {
  let capturedVars = null;
  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    capturedVars = body.variables;
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          data: {
            user: {
              login: 'RavvyS',
              year: {
                contributionCalendar: {
                  totalContributions: 5,
                  weeks: [
                    {
                      contributionDays: [
                        { date: '2026-11-30', contributionCount: 5, weekday: 1 },
                        { date: '2026-12-01', contributionCount: 0, weekday: 2 },
                      ],
                    },
                  ],
                },
              },
            },
          },
        }),
    };
  };

  const client = createGitHubClient({ token: 'fake', fetchImpl: fakeFetch });
  const snap = await client.getContributionSnapshot({
    username: 'RavvyS',
    todayKey: '2026-12-01',
    timeZone: 'Asia/Colombo',
    targetDays: 365,
  });

  assert.equal(snap.exactTodayCount, 0);
  assert.equal(snap.days.find((d) => d.date === '2026-12-01').contributionCount, 0);
  assert.equal(snap.days.find((d) => d.date === '2026-11-30').contributionCount, 5);
  assert.equal(capturedVars.winTo, '2026-12-01T23:59:59.999Z');
});

test('GitHub client automatically retries transient 502 server errors', async () => {
  let attempts = 0;
  const fakeFetch = async () => {
    attempts += 1;
    if (attempts === 1) {
      return { ok: false, status: 502, statusText: 'Bad Gateway', text: async () => '{"message":"Bad Gateway"}' };
    }
    return { ok: true, status: 200, text: async () => '{"ok":true}' };
  };

  const client = createGitHubClient({ token: 'fake', fetchImpl: fakeFetch, retryDelayMs: 5 });
  const data = await client.requestJson('https://api.github.com/zen');
  assert.equal(attempts, 2);
  assert.equal(data.ok, true);
});

test('listQueuedMilestonePRs blocks external forks and untrusted PR authors', async () => {
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify([
        {
          number: 10,
          draft: false,
          title: '[Day 011] Trusted same-repo PR',
          html_url: 'https://github.com/RavvyS/devtoolkit/pull/10',
          user: { login: 'RavvyS' },
          head: { ref: 'milestone/day-011', sha: 'sha-10', repo: { full_name: 'RavvyS/devtoolkit' } },
          labels: [{ name: 'git100-ready' }],
        },
        {
          number: 11,
          draft: false,
          title: '[Day 009] External fork PR',
          html_url: 'https://github.com/RavvyS/devtoolkit/pull/11',
          user: { login: 'RavvyS' },
          head: { ref: 'milestone/day-009', sha: 'sha-11', repo: { full_name: 'attacker/devtoolkit' } },
          labels: [{ name: 'git100-ready' }],
        },
        {
          number: 12,
          draft: false,
          title: '[Day 008] Other author PR',
          html_url: 'https://github.com/RavvyS/devtoolkit/pull/12',
          user: { login: 'stranger' },
          head: { ref: 'milestone/day-008', sha: 'sha-12', repo: { full_name: 'RavvyS/devtoolkit' } },
          labels: [{ name: 'git100-ready' }],
        },
      ]),
  });

  const client = createGitHubClient({ token: 'fake', fetchImpl: fakeFetch });
  const prs = await client.listQueuedMilestonePRs({
    owner: 'RavvyS',
    repo: 'devtoolkit',
    label: 'git100-ready',
    allowedAuthor: 'RavvyS',
    sameRepoOnly: true,
  });

  assert.equal(prs.length, 1);
  assert.equal(prs[0].number, 10);
  assert.equal(prs[0].author, 'RavvyS');
});
