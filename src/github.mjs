import { getUtcRangeForLocalDate, getWindowUtcRange } from './date.mjs';

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_GRAPHQL_URL = 'https://api.github.com/graphql';

/**
 * Extracts a numeric roadmap ordering priority from a PR's branch name or title.
 * Examples: "milestone/day-014", "day-14-auth", "[Day 14] Add chart" -> 14.
 * Falls back to PR number when no explicit day index exists.
 * @param {{ title?: string, head?: { ref?: string }, number: number }} pr
 * @returns {number}
 */
export function extractMilestoneOrder(pr) {
  const candidates = [pr.head?.ref || '', pr.title || ''];
  for (const text of candidates) {
    const match = text.match(/(?:day|milestone|step)[-_/\s#]*0*(\d{1,4})\b/i);
    if (match) {
      return Number.parseInt(match[1], 10);
    }
  }
  return 100000 + Number(pr.number || 0);
}

/**
 * Creates a GitHub GraphQL + REST client using native fetch.
 * @param {{ token: string, fetchImpl?: typeof fetch }} options
 */
export function createGitHubClient({ token, fetchImpl = globalThis.fetch }) {
  if (!fetchImpl) {
    throw new Error('Global fetch is unavailable; Node 20+ is required.');
  }

  async function requestJson(url, init = {}) {
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'git100-streak-engine',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.headers || {}),
    };

    const res = await fetchImpl(url, { ...init, headers });
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }

    if (!res.ok) {
      const msg = data?.message || res.statusText || `HTTP ${res.status}`;
      const error = new Error(`GitHub API ${res.status}: ${msg}`);
      error.status = res.status;
      error.response = data;
      throw error;
    }

    return data;
  }

  /**
   * Fetches both exact local-day contribution count AND the 365-day contribution calendar.
   */
  async function getContributionSnapshot({ username, todayKey, timeZone = 'Asia/Colombo', targetDays = 365 }) {
    const dayRange = getUtcRangeForLocalDate(todayKey, timeZone);
    const windowRange = getWindowUtcRange(todayKey, timeZone, Math.min(365, targetDays));

    const query = `
      query Git100Contributions($login: String!, $dayFrom: DateTime!, $dayTo: DateTime!, $winFrom: DateTime!, $winTo: DateTime!) {
        user(login: $login) {
          login
          today: contributionsCollection(from: $dayFrom, to: $dayTo) {
            totalCommitContributions
            totalPullRequestContributions
            totalIssueContributions
            totalPullRequestReviewContributions
            restrictedContributionsCount
            contributionCalendar {
              totalContributions
            }
          }
          year: contributionsCollection(from: $winFrom, to: $winTo) {
            contributionCalendar {
              totalContributions
              weeks {
                contributionDays {
                  date
                  contributionCount
                  weekday
                }
              }
            }
          }
        }
      }
    `;

    const payload = await requestJson(GITHUB_GRAPHQL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query,
        variables: {
          login: username,
          dayFrom: dayRange.fromIso,
          dayTo: dayRange.toIso,
          winFrom: windowRange.fromIso,
          winTo: windowRange.toIso,
        },
      }),
    });

    if (payload.errors?.length) {
      throw new Error(`GitHub GraphQL error: ${payload.errors.map((e) => e.message).join('; ')}`);
    }

    const user = payload.data?.user;
    if (!user) {
      throw new Error(`GitHub user "${username}" not found.`);
    }

    const todayBlock = user.today;
    const exactTodayCount =
      Number(todayBlock.totalCommitContributions || 0) +
      Number(todayBlock.totalPullRequestContributions || 0) +
      Number(todayBlock.totalIssueContributions || 0) +
      Number(todayBlock.totalPullRequestReviewContributions || 0) +
      Number(todayBlock.restrictedContributionsCount || 0);

    const calendarDays = [];
    for (const week of user.year.contributionCalendar.weeks || []) {
      for (const day of week.contributionDays || []) {
        calendarDays.push({
          date: day.date,
          contributionCount: Number(day.contributionCount || 0),
          weekday: day.weekday,
        });
      }
    }

    // Ensure today's calendar entry reflects exact timezone-bounded count
    const idx = calendarDays.findIndex((d) => d.date === todayKey);
    if (idx >= 0) {
      calendarDays[idx].contributionCount = Math.max(calendarDays[idx].contributionCount, exactTodayCount);
    } else {
      calendarDays.push({ date: todayKey, contributionCount: exactTodayCount, weekday: new Date().getUTCDay() });
    }

    return {
      username: user.login,
      todayKey,
      exactTodayCount,
      days: calendarDays,
      dayRange,
      windowRange,
    };
  }

  /**
   * Lists open milestone PRs carrying the configured label, sorted in roadmap day order.
   */
  async function listQueuedMilestonePRs({ owner, repo, label = 'git100-ready', defaultBranch = 'main' }) {
    const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&base=${encodeURIComponent(defaultBranch)}&per_page=100`;
    const pulls = await requestJson(url);

    const matching = pulls
      .filter((pr) => !pr.draft)
      .filter((pr) => !label || (pr.labels || []).some((l) => l.name?.toLowerCase() === label.toLowerCase()))
      .map((pr) => ({
        number: pr.number,
        title: pr.title,
        htmlUrl: pr.html_url,
        branch: pr.head?.ref,
        sha: pr.head?.sha,
        mergeableState: pr.mergeable_state,
        order: extractMilestoneOrder(pr),
        labels: (pr.labels || []).map((l) => l.name),
      }))
      .sort((a, b) => a.order - b.order || a.number - b.number);

    return matching;
  }

  /**
   * Evaluates GitHub Actions Check Runs + Commit Statuses for a commit SHA.
   */
  async function getCommitCiStatus({ owner, repo, sha, requireAtLeastOneCheck = false }) {
    const encodedOwner = encodeURIComponent(owner);
    const encodedRepo = encodeURIComponent(repo);

    const [checkRunsData, statusData] = await Promise.all([
      requestJson(`${GITHUB_API_BASE}/repos/${encodedOwner}/${encodedRepo}/commits/${sha}/check-runs`),
      requestJson(`${GITHUB_API_BASE}/repos/${encodedOwner}/${encodedRepo}/commits/${sha}/status`),
    ]);

    const checkRuns = checkRunsData?.check_runs || [];
    const statuses = statusData?.statuses || [];

    const summary = [];
    let hasFailure = false;
    let hasPending = false;

    for (const run of checkRuns) {
      summary.push({ name: run.name, status: run.status, conclusion: run.conclusion });
      if (run.status !== 'completed') {
        hasPending = true;
      } else if (!['success', 'neutral', 'skipped'].includes(run.conclusion)) {
        hasFailure = true;
      }
    }

    for (const st of statuses) {
      summary.push({ name: st.context, status: 'completed', conclusion: st.state });
      if (st.state === 'pending') hasPending = true;
      if (st.state === 'failure' || st.state === 'error') hasFailure = true;
    }

    const totalChecks = summary.length;
    let state = 'green';
    if (hasFailure) {
      state = 'failing';
    } else if (hasPending) {
      state = 'pending';
    } else if (totalChecks === 0 && requireAtLeastOneCheck) {
      state = 'missing';
    }

    return {
      state,
      totalChecks,
      checks: summary,
    };
  }

  /**
   * Squash-merges a PR onto main using the authenticated user's token so GitHub creates
   * a fresh commit on main with TODAY'S timestamp credited to the user's account.
   */
  async function squashMergePullRequest({ owner, repo, pullNumber, sha, commitTitle, commitMessage }) {
    const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/merge`;
    return requestJson(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sha,
        commit_title: commitTitle,
        commit_message: commitMessage,
        merge_method: 'squash',
      }),
    });
  }

  /**
   * Triggers a workflow_dispatch event (used by CLI & companion).
   */
  async function triggerWorkflowDispatch({ owner, repo, workflowId = 'daily-fallback.yml', ref = 'main', inputs = {} }) {
    const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(workflowId)}/dispatches`;
    return requestJson(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref, inputs }),
    });
  }

  return {
    requestJson,
    getContributionSnapshot,
    listQueuedMilestonePRs,
    getCommitCiStatus,
    squashMergePullRequest,
    triggerWorkflowDispatch,
  };
}
