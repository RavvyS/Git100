/**
 * Timezone-safe date and streak math for 365-day GitHub contribution tracking.
 * Uses only standard Intl APIs so it runs identically on macOS, Linux, and GitHub Actions.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Returns YYYY-MM-DD in the specified IANA timezone.
 * @param {Date} [date]
 * @param {string} [timeZone]
 * @returns {string}
 */
export function getDateKeyInTimeZone(date = new Date(), timeZone = 'Asia/Colombo') {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const map = Object.fromEntries(parts.filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

/**
 * Returns signed offset in minutes for an instant in a timezone (e.g. +330 for Asia/Colombo).
 * @param {Date} date
 * @param {string} timeZone
 * @returns {number}
 */
export function getTimeZoneOffsetMinutes(date, timeZone = 'Asia/Colombo') {
  const truncatedMs = Math.floor(date.getTime() / 1000) * 1000;
  const normalized = new Date(truncatedMs);

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(normalized);

  const map = Object.fromEntries(parts.filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]));
  const wallClockAsUtc = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    Number(map.hour),
    Number(map.minute),
    Number(map.second),
  );

  return Math.round((wallClockAsUtc - truncatedMs) / 60000);
}

/**
 * Adds signed calendar days to a YYYY-MM-DD string.
 * @param {string} dateKey
 * @param {number} deltaDays
 * @returns {string}
 */
export function addCalendarDays(dateKey, deltaDays) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const year = utc.getUTCFullYear();
  const month = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const day = String(utc.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Converts a local calendar day (YYYY-MM-DD in `timeZone`) into exact UTC ISO start/end timestamps.
 * Handles fractional offsets (+05:30) and DST transitions cleanly.
 * @param {string} dateKey
 * @param {string} [timeZone]
 * @returns {{ fromIso: string, toIso: string }}
 */
export function getUtcRangeForLocalDate(dateKey, timeZone = 'Asia/Colombo') {
  const resolveLocalMidnight = (key) => {
    const nominalUtc = Date.parse(`${key}T00:00:00.000Z`);
    const offset1 = getTimeZoneOffsetMinutes(new Date(nominalUtc), timeZone);
    const guess1 = nominalUtc - offset1 * 60000;
    const offset2 = getTimeZoneOffsetMinutes(new Date(guess1), timeZone);
    return nominalUtc - offset2 * 60000;
  };

  const startMs = resolveLocalMidnight(dateKey);
  const nextDayKey = addCalendarDays(dateKey, 1);
  const endMs = resolveLocalMidnight(nextDayKey) - 1;

  return {
    fromIso: new Date(startMs).toISOString(),
    toIso: new Date(endMs).toISOString(),
  };
}

/**
 * Checks whether the current instant maps to the same calendar date in both local timezone and UTC.
 * Committing during the overlap window (e.g. 22:17 Asia/Colombo = 16:47 UTC) guarantees the green
 * contribution square lands on the exact same day for both local and UTC viewers.
 * @param {Date} [date]
 * @param {string} [timeZone]
 */
export function getUtcOverlapInfo(date = new Date(), timeZone = 'Asia/Colombo') {
  const localDate = getDateKeyInTimeZone(date, timeZone);
  const utcDate = getDateKeyInTimeZone(date, 'UTC');
  return {
    localDate,
    utcDate,
    alignedWithUtc: localDate === utcDate,
  };
}

/**
 * Computes 365-day contribution statistics from a chronological array of calendar days.
 * @param {Array<{ date: string, contributionCount: number }>} days
 * @param {string} todayKey
 * @param {number} [targetDays]
 */
export function calculateStreakStats(days, todayKey, targetDays = 365) {
  const sorted = [...days]
    .filter((d) => d && typeof d.date === 'string' && d.date <= todayKey)
    .sort((a, b) => a.date.localeCompare(b.date));

  const dayMap = new Map(sorted.map((d) => [d.date, Number(d.contributionCount || 0)]));
  const todayCount = dayMap.get(todayKey) ?? 0;

  let totalContributions = 0;
  let activeDays = 0;
  let longestStreak = 0;
  let running = 0;
  let prevDate = null;

  for (const entry of sorted) {
    const count = Number(entry.contributionCount || 0);
    totalContributions += count;
    if (count > 0) {
      activeDays += 1;
      if (prevDate && addCalendarDays(prevDate, 1) === entry.date) {
        running += 1;
      } else {
        running = 1;
      }
      if (running > longestStreak) longestStreak = running;
      prevDate = entry.date;
    } else {
      running = 0;
      prevDate = null;
    }
  }

  // Current streak counts backwards from today if today > 0, otherwise from yesterday (active streak at risk today).
  let currentStreak = 0;
  let cursor = todayCount > 0 ? todayKey : addCalendarDays(todayKey, -1);
  while ((dayMap.get(cursor) ?? 0) > 0) {
    currentStreak += 1;
    cursor = addCalendarDays(cursor, -1);
  }

  const windowStart = addCalendarDays(todayKey, -(targetDays - 1));
  const activeDaysInWindow = sorted.filter(
    (d) => d.date >= windowStart && d.date <= todayKey && Number(d.contributionCount || 0) > 0,
  ).length;

  return {
    todayKey,
    todayCount,
    committedToday: todayCount > 0,
    currentStreak,
    longestStreak,
    activeDays,
    activeDaysInWindow,
    totalContributions,
    targetDays,
    progressPercent: Math.min(100, Math.round((currentStreak / targetDays) * 1000) / 10),
    streakAtRisk: todayCount === 0 && currentStreak > 0,
    daysRemaining: Math.max(0, targetDays - currentStreak),
    windowStart,
  };
}

/**
 * Formats an ISO range covering the last `lookbackDays` ending at `todayKey` in `timeZone`.
 * @param {string} todayKey
 * @param {string} [timeZone]
 * @param {number} [lookbackDays]
 */
export function getWindowUtcRange(todayKey, timeZone = 'Asia/Colombo', lookbackDays = 365) {
  const clampedDays = Math.max(1, Math.min(365, lookbackDays));
  const startDateKey = addCalendarDays(todayKey, -(clampedDays - 1));
  const { fromIso } = getUtcRangeForLocalDate(startDateKey, timeZone);
  const { toIso } = getUtcRangeForLocalDate(todayKey, timeZone);
  return { startDateKey, endDateKey: todayKey, fromIso, toIso, spanMs: Date.parse(toIso) - Date.parse(fromIso) + DAY_MS };
}
