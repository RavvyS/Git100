import test from 'node:test';
import assert from 'node:assert/strict';

import {
  addCalendarDays,
  calculateStreakStats,
  getDateKeyInTimeZone,
  getTimeZoneOffsetMinutes,
  getUtcOverlapInfo,
  getUtcRangeForLocalDate,
} from '../src/date.mjs';

test('Asia/Colombo (+05:30) date resolution and UTC day bounds', () => {
  // 2026-11-28T20:00:00Z is 2026-11-29 01:30:00 in Asia/Colombo
  const instant = new Date('2026-11-28T20:00:00.000Z');
  assert.equal(getDateKeyInTimeZone(instant, 'UTC'), '2026-11-28');
  assert.equal(getDateKeyInTimeZone(instant, 'Asia/Colombo'), '2026-11-29');
  assert.equal(getTimeZoneOffsetMinutes(instant, 'Asia/Colombo'), 330);

  const range = getUtcRangeForLocalDate('2026-11-28', 'Asia/Colombo');
  assert.equal(range.fromIso, '2026-11-27T18:30:00.000Z');
  assert.equal(range.toIso, '2026-11-28T18:29:59.999Z');
});

test('UTC overlap alignment check proves 22:17 Asia/Colombo shares UTC calendar date', () => {
  // 22:17 Asia/Colombo = 16:47 UTC (same date!)
  const aligned = getUtcOverlapInfo(new Date('2026-11-28T16:47:00.000Z'), 'Asia/Colombo');
  assert.equal(aligned.localDate, '2026-11-28');
  assert.equal(aligned.utcDate, '2026-11-28');
  assert.equal(aligned.alignedWithUtc, true);

  // 01:00 Asia/Colombo = 19:30 previous UTC day (misaligned!)
  const misaligned = getUtcOverlapInfo(new Date('2026-11-27T19:30:00.000Z'), 'Asia/Colombo');
  assert.equal(misaligned.localDate, '2026-11-28');
  assert.equal(misaligned.utcDate, '2026-11-27');
  assert.equal(misaligned.alignedWithUtc, false);
});

test('calculateStreakStats tracks 365-day progress, longest streak, and streak-at-risk', () => {
  const todayKey = '2026-11-28';
  const days = [];
  // 10-day streak earlier in year
  for (let i = 30; i > 20; i -= 1) {
    days.push({ date: addCalendarDays(todayKey, -i), contributionCount: 2 });
  }
  // 4-day active streak ending yesterday (today still 0 -> streak at risk!)
  for (let i = 4; i >= 1; i -= 1) {
    days.push({ date: addCalendarDays(todayKey, -i), contributionCount: 1 });
  }
  days.push({ date: todayKey, contributionCount: 0 });

  const stats = calculateStreakStats(days, todayKey, 365);
  assert.equal(stats.committedToday, false);
  assert.equal(stats.currentStreak, 4);
  assert.equal(stats.longestStreak, 10);
  assert.equal(stats.streakAtRisk, true);
  assert.equal(stats.daysRemaining, 361);

  // Now commit today -> streak becomes 5 and no longer at risk
  days[days.length - 1].contributionCount = 1;
  const after = calculateStreakStats(days, todayKey, 365);
  assert.equal(after.committedToday, true);
  assert.equal(after.currentStreak, 5);
  assert.equal(after.streakAtRisk, false);
});
