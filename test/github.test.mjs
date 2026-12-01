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
