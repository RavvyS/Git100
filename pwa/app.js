const STORAGE_KEY = 'git100_pwa_config_v1';
const THEME_STORAGE_KEY = 'color-scheme';

const elements = {
  demoBanner: document.getElementById('demo-banner'),
  repoSubtitle: document.getElementById('repo-subtitle'),
  todayDateLabel: document.getElementById('today-date-label'),
  currentStreak: document.getElementById('current-streak'),
  targetDays: document.getElementById('target-days'),
  todayBadge: document.getElementById('today-badge'),
  progressEl: document.getElementById('streak-progress'),
  progressPercent: document.getElementById('progress-percent'),
  kpiToday: document.getElementById('kpi-today'),
  kpiLongest: document.getElementById('kpi-longest'),
  kpiQueue: document.getElementById('kpi-queue'),
  kpiActive: document.getElementById('kpi-active'),
  utcChip: document.getElementById('utc-alignment-chip'),
  totalContribs: document.getElementById('total-contribs'),
  heatmapGrid: document.getElementById('heatmap-grid'),
  prList: document.getElementById('pr-list'),
  queueHealthBadge: document.getElementById('queue-health-badge'),
  labelDisplay: document.getElementById('label-display'),
  actionFeedback: document.getElementById('action-feedback'),
  forceDispatch: document.getElementById('force-dispatch'),
  btnRefresh: document.getElementById('btn-refresh'),
  btnOpenSettings: document.getElementById('btn-open-settings'),
  btnBannerConnect: document.getElementById('btn-banner-connect'),
  btnCloseSettings: document.getElementById('btn-close-settings'),
  btnCancelSettings: document.getElementById('btn-cancel-settings'),
  btnClearConfig: document.getElementById('btn-clear-config'),
  btnShipNow: document.getElementById('btn-ship-now'),
  btnDryRun: document.getElementById('btn-dry-run'),
  btnSendReminder: document.getElementById('btn-send-reminder'),
  settingsDialog: document.getElementById('settings-dialog'),
  settingsForm: document.getElementById('settings-form'),
  themeSystemLabel: document.getElementById('theme-system-label'),
};

function getDateKey(date, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const map = Object.fromEntries(parts.filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]));
    return `${map.year}-${map.month}-${map.day}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function addDays(dateKey, delta) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d + delta));
  return `${utc.getUTCFullYear()}-${String(utc.getUTCMonth() + 1).padStart(2, '0')}-${String(utc.getUTCDate()).padStart(2, '0')}`;
}

function loadSavedConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveConfig(cfg) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch {}
}

function clearSavedConfig() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {}
}

/* --- Theme handling synced with <meta name="color-scheme"> --- */
const darkMedia = window.matchMedia('(prefers-color-scheme: dark)');

function updateSystemThemeLabel() {
  const resolved = darkMedia.matches ? 'dark' : 'light';
  elements.themeSystemLabel.textContent = `System (${resolved})`;
}

function applyThemePreference(pref) {
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (pref === 'light' || pref === 'dark') {
    meta.content = pref;
    try {
      localStorage.setItem(THEME_STORAGE_KEY, pref);
    } catch {}
  } else {
    meta.content = 'light dark';
    try {
      localStorage.removeItem(THEME_STORAGE_KEY);
    } catch {}
  }
}

function syncThemeRadiosFromStorage() {
  let stored = null;
  try {
    stored = localStorage.getItem(THEME_STORAGE_KEY);
  } catch {}
  const val = stored === 'light' || stored === 'dark' ? stored : 'system';
  const radio = elements.settingsForm.querySelector(`input[name="theme"][value="${val}"]`);
  if (radio) radio.checked = true;
}

darkMedia.addEventListener('change', updateSystemThemeLabel);
window.addEventListener('storage', (e) => {
  if (e.key === THEME_STORAGE_KEY) {
    document.querySelector('meta[name="color-scheme"]').content = e.newValue ?? 'light dark';
    syncThemeRadiosFromStorage();
  }
});

/* --- Dialog light-dismiss fallback for browsers without closedby (Safari) --- */
if (!('closedBy' in HTMLDialogElement.prototype)) {
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  elements.settingsDialog.addEventListener('pointerdown', (e) => {
    pressedOutside = outside(e, elements.settingsDialog);
  });
  elements.settingsDialog.addEventListener('pointerup', (e) => {
    if (pressedOutside && outside(e, elements.settingsDialog)) {
      elements.settingsDialog.close();
    }
  });
}

elements.settingsDialog.addEventListener('close', () => {
  // Always clear returnValue so stale values do not leak on subsequent Esc dismissals
  elements.settingsDialog.returnValue = '';
});

/* --- Accessible :user-invalid ARIA sync + legacy fallback --- */
function initAccessibleValidation(form) {
  const announcer = document.createElement('div');
  announcer.setAttribute('aria-live', 'polite');
  announcer.classList.add('visually-hidden');
  document.body.append(announcer);

  let announceTimer;
  let announcedField;
  const flagged = new WeakSet();
  const announced = new WeakSet();
  const supportsUserInvalid = CSS.supports('selector(:user-invalid)');
  const dirtyState = new WeakMap();

  const linkError = (el, shown) => {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const ids = (el.getAttribute('aria-describedby') || '').split(/\s+/).filter((id) => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
    else el.removeAttribute('aria-describedby');
  };

  const announceError = (el) => {
    const errNode = document.getElementById(el.dataset.error);
    if (!errNode) return;
    const labelText = el.labels?.[0]?.textContent?.trim() || el.name;
    clearTimeout(announceTimer);
    announcer.textContent = '';
    announcedField = el;
    announceTimer = setTimeout(() => {
      announcer.textContent = `${labelText}: ${errNode.textContent.trim()}`;
    }, 450);
  };

  const syncAria = (el, shouldAnnounce = false) => {
    if (!el.matches?.('input, select, textarea')) return;
    const invalid = supportsUserInvalid
      ? el.matches(':user-invalid')
      : el.classList.contains('user-invalid-fallback');

    if (invalid) {
      if (shouldAnnounce && !announced.has(el)) {
        announceError(el);
        announced.add(el);
      }
      el.setAttribute('aria-invalid', 'true');
      linkError(el, true);
      flagged.add(el);
    } else if (flagged.has(el) || el.getAttribute('aria-invalid') !== 'true') {
      el.setAttribute('aria-invalid', 'false');
      linkError(el, false);
      flagged.delete(el);
      announced.delete(el);
      if (announcedField === el) {
        clearTimeout(announceTimer);
        announcer.textContent = '';
      }
    }
  };

  form.querySelectorAll('input, select, textarea').forEach((el) => {
    el.setAttribute('aria-invalid', 'false');
  });

  if (!supportsUserInvalid) {
    const updateFallback = (el) => {
      const valid = el.validity.valid;
      el.classList.toggle('user-invalid-fallback', !valid);
      el.classList.toggle('user-valid-fallback', valid);
      syncAria(el, !valid);
    };
    form.addEventListener('blur', (e) => {
      const st = dirtyState.get(e.target) || { interacted: false, blurred: false };
      st.blurred = true;
      dirtyState.set(e.target, st);
      if (st.interacted) updateFallback(e.target);
    }, true);
    form.addEventListener('input', (e) => {
      const st = dirtyState.get(e.target) || { interacted: false, blurred: false };
      st.interacted = true;
      dirtyState.set(e.target, st);
      if (st.blurred) updateFallback(e.target);
    });
    form.addEventListener('invalid', (e) => {
      dirtyState.set(e.target, { interacted: true, blurred: true });
      updateFallback(e.target);
    }, true);
  } else {
    form.addEventListener('blur', (e) => syncAria(e.target, true), true);
    form.addEventListener('input', (e) => syncAria(e.target, false));
    form.addEventListener('invalid', (e) => {
      announced.add(e.target);
      syncAria(e.target, false);
    }, true);
  }
}

/* --- Demo preview generator when user hasn't connected a token yet --- */
function buildDemoSnapshot(timeZone) {
  const todayKey = getDateKey(new Date(), timeZone);
  const days = [];
  for (let i = 364; i >= 0; i -= 1) {
    const date = addDays(todayKey, -i);
    const pseudo = (i * 17 + 5) % 11;
    const count = i === 0 ? 0 : i < 42 ? (pseudo % 4) + 1 : pseudo > 2 ? pseudo % 5 : 0;
    days.push({ date, contributionCount: count });
  }
  return {
    isDemo: true,
    todayKey,
    days,
    prs: [
      { number: 14, title: '[Day 043] Add rate-limit retry helper + unit tests', html_url: '#', branch: 'milestone/day-043-retry', ci: 'green' },
      { number: 15, title: '[Day 044] Implement CSV export endpoint', html_url: '#', branch: 'milestone/day-044-csv', ci: 'green' },
      { number: 16, title: '[Day 045] Add dark-mode chart tooltips', html_url: '#', branch: 'milestone/day-045-tooltips', ci: 'green' },
    ],
  };
}

function computeStats(days, todayKey, targetDays = 365) {
  const map = new Map(days.map((d) => [d.date, Number(d.contributionCount || 0)]));
  const todayCount = map.get(todayKey) ?? 0;
  let total = 0;
  let active = 0;
  let longest = 0;
  let run = 0;
  let prev = null;

  for (const d of days) {
    const c = Number(d.contributionCount || 0);
    total += c;
    if (c > 0) {
      active += 1;
      run = prev && addDays(prev, 1) === d.date ? run + 1 : 1;
      if (run > longest) longest = run;
      prev = d.date;
    } else {
      run = 0;
      prev = null;
    }
  }

  let currentStreak = 0;
  let cursor = todayCount > 0 ? todayKey : addDays(todayKey, -1);
  while ((map.get(cursor) ?? 0) > 0) {
    currentStreak += 1;
    cursor = addDays(cursor, -1);
  }

  return {
    todayCount,
    committedToday: todayCount > 0,
    currentStreak,
    longestStreak: longest,
    activeDays: active,
    totalContributions: total,
    progressPercent: Math.min(100, Math.round((currentStreak / targetDays) * 1000) / 10),
  };
}

async function fetchLiveGitHubData(cfg) {
  const todayKey = getDateKey(new Date(), cfg.timezone || 'Asia/Colombo');
  const fromDate = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
  const toDate = new Date().toISOString();

  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${cfg.token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };

  const gqlRes = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: `
        query ($login: String!, $from: DateTime!, $to: DateTime!) {
          user(login: $login) {
            contributionsCollection(from: $from, to: $to) {
              contributionCalendar {
                weeks {
                  contributionDays { date contributionCount }
                }
              }
            }
          }
        }
      `,
      variables: { login: cfg.username, from: fromDate, to: toDate },
    }),
  });

  const gqlJson = await gqlRes.json();
  if (!gqlRes.ok || gqlJson.errors?.length) {
    throw new Error(gqlJson.errors?.[0]?.message || gqlJson.message || `GraphQL HTTP ${gqlRes.status}`);
  }

  const days = [];
  for (const w of gqlJson.data.user.contributionsCollection.contributionCalendar.weeks) {
    for (const d of w.contributionDays) {
      days.push({ date: d.date, contributionCount: d.contributionCount });
    }
  }

  const prRes = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/pulls?state=open&per_page=30`,
    { headers },
  );
  const pulls = prRes.ok ? await prRes.json() : [];
  const labelLower = (cfg.label || 'git100-ready').toLowerCase();
  const queuedPrs = (Array.isArray(pulls) ? pulls : [])
    .filter((pr) => !pr.draft && (pr.labels || []).some((l) => l.name?.toLowerCase() === labelLower))
    .map((pr) => ({
      number: pr.number,
      title: pr.title,
      html_url: pr.html_url,
      branch: pr.head?.ref || '',
      ci: 'ready',
    }));

  return { isDemo: false, todayKey, days, prs: queuedPrs };
}

function levelForCount(count) {
  if (count <= 0) return 0;
  if (count === 1) return 1;
  if (count <= 3) return 2;
  if (count <= 6) return 3;
  return 4;
}

function renderDashboard(data, cfg) {
  const tz = cfg?.timezone || 'Asia/Colombo';
  const stats = computeStats(data.days, data.todayKey, 365);

  elements.demoBanner.hidden = !data.isDemo;
  elements.repoSubtitle.textContent = data.isDemo
    ? 'Demo Preview — Connect Repo'
    : `${cfg.owner}/${cfg.repo}`;
  elements.todayDateLabel.textContent = `${data.todayKey} (${tz})`;
  elements.currentStreak.textContent = String(stats.currentStreak);
  elements.targetDays.textContent = '365';
  elements.progressEl.value = stats.currentStreak;
  elements.progressPercent.textContent = `${stats.progressPercent}%`;

  elements.todayBadge.textContent = stats.committedToday ? 'Committed Today' : 'Pending Today';
  elements.todayBadge.className = `status-pill ${stats.committedToday ? 'status-done' : 'status-pending'}`;

  elements.kpiToday.textContent = String(stats.todayCount);
  elements.kpiLongest.textContent = `${stats.longestStreak}d`;
  elements.kpiQueue.textContent = String(data.prs.length);
  elements.kpiActive.textContent = String(stats.activeDays);
  elements.totalContribs.textContent = `${stats.totalContributions} contributions`;
  elements.utcChip.textContent = tz;
  elements.labelDisplay.textContent = cfg?.label || 'git100-ready';

  elements.queueHealthBadge.textContent =
    data.prs.length >= 5 ? `Healthy (${data.prs.length})` : data.prs.length > 0 ? `Low (${data.prs.length})` : 'Queue Empty';

  // Render 365-day heatmap and scroll to the newest week (today) on narrow screens
  elements.heatmapGrid.replaceChildren();
  const frag = document.createDocumentFragment();
  for (const d of data.days.slice(-365)) {
    const cell = document.createElement('span');
    cell.className = `cell level-${levelForCount(d.contributionCount)}`;
    cell.title = `${d.date}: ${d.contributionCount} contribution(s)`;
    cell.setAttribute('aria-label', cell.title);
    frag.append(cell);
  }
  elements.heatmapGrid.append(frag);
  const scroller = document.getElementById('heatmap-scroll');
  if (scroller) {
    requestAnimationFrame(() => {
      scroller.scrollLeft = scroller.scrollWidth;
    });
  }

  // Render queued PRs
  elements.prList.replaceChildren();
  if (data.prs.length === 0) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'No open PRs carrying the queue label yet — Tier-2 AI runner will take over if enabled.';
    elements.prList.append(li);
  } else {
    for (const pr of data.prs) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.className = 'pr-item';
      a.href = pr.html_url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';

      const info = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'pr-item-title';
      title.textContent = `#${pr.number} ${pr.title}`;
      const meta = document.createElement('div');
      meta.className = 'pr-item-meta';
      meta.textContent = pr.branch;
      info.append(title, meta);

      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.textContent = pr.ci === 'green' ? 'CI Green' : 'Queued';
      a.append(info, chip);
      li.append(a);
      elements.prList.append(li);
    }
  }
}

function showFeedback(text, kind = 'ok') {
  elements.actionFeedback.hidden = false;
  elements.actionFeedback.className = `feedback ${kind}`;
  elements.actionFeedback.textContent = text;
}

async function triggerWorkflow(mode, dryRun = false) {
  const cfg = loadSavedConfig();
  if (!cfg?.token) {
    showFeedback('Connect your GitHub repo and PAT first to trigger workflows from mobile.', 'err');
    elements.settingsDialog.showModal();
    return;
  }

  const [dispatchOwner, dispatchRepo] = cfg.engineRepo
    ? cfg.engineRepo.split('/')
    : [cfg.owner, cfg.repo];
  const workflowId = mode === 'remind' ? 'daily-reminder.yml' : 'daily-fallback.yml';
  const inputs =
    mode === 'remind'
      ? { force: String(elements.forceDispatch.checked) }
      : {
          mode: 'fallback',
          dry_run: String(dryRun),
          force: String(elements.forceDispatch.checked),
        };

  showFeedback(`Dispatching ${workflowId} on ${dispatchOwner}/${dispatchRepo}...`, 'ok');

  try {
    const res = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(dispatchOwner)}/${encodeURIComponent(dispatchRepo)}/actions/workflows/${encodeURIComponent(workflowId)}/dispatches`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${cfg.token}`,
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: JSON.stringify({ ref: 'main', inputs }),
      },
    );

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.message || `HTTP ${res.status}`);
    }

    showFeedback(
      `Triggered ${workflowId}${dryRun ? ' (dry run)' : ''} on ${dispatchOwner}/${dispatchRepo}. Refresh in ~20s to see updated streak.`,
      'ok',
    );
  } catch (err) {
    showFeedback(`Dispatch failed: ${err.message}`, 'err');
  }
}

async function refreshAll() {
  const cfg = loadSavedConfig();
  if (!cfg?.token) {
    renderDashboard(buildDemoSnapshot('Asia/Colombo'), cfg);
    return;
  }

  elements.btnRefresh.disabled = true;
  elements.btnRefresh.textContent = 'Syncing...';
  try {
    const live = await fetchLiveGitHubData(cfg);
    renderDashboard(live, cfg);
  } catch (err) {
    showFeedback(`Could not sync GitHub data: ${err.message}`, 'err');
  } finally {
    elements.btnRefresh.disabled = false;
    elements.btnRefresh.textContent = 'Refresh';
  }
}

function populateSettingsForm() {
  const cfg = loadSavedConfig() || {};
  elements.settingsForm.username.value = cfg.username || '';
  elements.settingsForm.owner.value = cfg.owner || cfg.username || '';
  elements.settingsForm.repo.value = cfg.repo || '';
  elements.settingsForm.engineRepo.value = cfg.engineRepo || '';
  elements.settingsForm.token.value = cfg.token || '';
  elements.settingsForm.label.value = cfg.label || 'git100-ready';
  elements.settingsForm.timezone.value = cfg.timezone || 'Asia/Colombo';
  syncThemeRadiosFromStorage();
}

function openSettings() {
  populateSettingsForm();
  elements.settingsDialog.showModal();
}

elements.btnOpenSettings.addEventListener('click', openSettings);
elements.btnBannerConnect.addEventListener('click', openSettings);
elements.btnCloseSettings.addEventListener('click', () => elements.settingsDialog.close('cancel'));
elements.btnCancelSettings.addEventListener('click', () => elements.settingsDialog.close('cancel'));
elements.btnRefresh.addEventListener('click', refreshAll);

elements.btnShipNow.addEventListener('click', () => triggerWorkflow('fallback', false));
elements.btnDryRun.addEventListener('click', () => triggerWorkflow('fallback', true));
elements.btnSendReminder.addEventListener('click', () => triggerWorkflow('remind', false));

elements.btnClearConfig.addEventListener('click', () => {
  clearSavedConfig();
  elements.settingsDialog.close('reset');
  showFeedback('Cleared saved credentials — switched back to Preview Mode.', 'ok');
  refreshAll();
});

elements.settingsForm.addEventListener('change', (e) => {
  if (e.target.name === 'theme') {
    applyThemePreference(e.target.value);
  }
});

elements.settingsForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!elements.settingsForm.checkValidity()) {
    const firstInvalid = elements.settingsForm.querySelector(':invalid');
    firstInvalid?.focus();
    return;
  }

  const fd = new FormData(elements.settingsForm);
  const cfg = {
    username: String(fd.get('username')).trim(),
    owner: String(fd.get('owner')).trim(),
    repo: String(fd.get('repo')).trim(),
    engineRepo: String(fd.get('engineRepo')).trim(),
    token: String(fd.get('token')).trim(),
    label: String(fd.get('label')).trim() || 'git100-ready',
    timezone: String(fd.get('timezone')).trim() || 'Asia/Colombo',
  };

  saveConfig(cfg);
  applyThemePreference(String(fd.get('theme') || 'system'));
  elements.settingsDialog.close('saved');
  showFeedback(`Connected to ${cfg.owner}/${cfg.repo}. Syncing live contribution graph...`, 'ok');
  refreshAll();
});

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

updateSystemThemeLabel();
initAccessibleValidation(elements.settingsForm);
refreshAll();
