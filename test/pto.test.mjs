import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_PTO_DAYS,
  isPtoCell,
  toDateKey,
  parseLocalDate,
  getScheduleColumnDates,
  collectSchedulePtoDays,
  getPtoDaysLeft,
  ptoUsedLabel,
  formatShiftTimes,
  normalizeScheduleCellValue,
  parseShiftHours,
} from '../modules/utils.js';

const HEADERS = [
  'Wed 12/23',
  'Thu 12/24',
  'Fri 12/25',
  'Sat 12/26',
  'Sun 12/27',
  'Mon 12/28',
  'Tue 12/29',
];
const REF = new Date(2026, 11, 19); // Sat Dec 19, 2026

test('isPtoCell: case/space-insensitive, nothing else counts', () => {
  assert.equal(isPtoCell('PTO'), true);
  assert.equal(isPtoCell(' pto '), true);
  assert.equal(isPtoCell('OFF'), false);
  assert.equal(isPtoCell('9am-5pm'), false);
  assert.equal(isPtoCell(''), false);
  assert.equal(isPtoCell(null), false);
});

test('PTO cells normalize to "PTO" and count as zero scheduled hours', () => {
  assert.equal(formatShiftTimes('pto'), 'PTO');
  assert.equal(normalizeScheduleCellValue(' Pto '), 'PTO');
  assert.equal(parseShiftHours('PTO'), 0);
});

test('toDateKey / parseLocalDate round-trip in local time', () => {
  const d = parseLocalDate('2027-01-06');
  assert.equal(d.getFullYear(), 2027);
  assert.equal(d.getMonth(), 0);
  assert.equal(d.getDate(), 6);
  assert.equal(toDateKey(d), '2027-01-06');
  assert.equal(parseLocalDate('nope'), null);
});

test('getScheduleColumnDates: reads dated headers', () => {
  const dates = getScheduleColumnDates({ headers: HEADERS }, REF);
  assert.deepEqual(dates, [
    '2026-12-23',
    '2026-12-24',
    '2026-12-25',
    '2026-12-26',
    '2026-12-27',
    '2026-12-28',
    '2026-12-29',
  ]);
});

test('getScheduleColumnDates: a week spanning New Year gets the right years', () => {
  const headers = ['Wed 12/30', 'Thu 12/31', 'Fri 1/1', 'Sat 1/2', 'Sun 1/3', 'Mon 1/4', 'Tue 1/5'];
  const dates = getScheduleColumnDates({ headers }, REF);
  assert.equal(dates[0], '2026-12-30');
  assert.equal(dates[1], '2026-12-31');
  assert.equal(dates[2], '2027-01-01');
  assert.equal(dates[6], '2027-01-05');
});

test('getScheduleColumnDates: a late-December schedule written in January stays in December', () => {
  const dates = getScheduleColumnDates({ headers: HEADERS }, new Date(2027, 0, 4));
  assert.equal(dates[0], '2026-12-23');
});

test('getScheduleColumnDates: undated headers fall back to the week range', () => {
  const content = {
    weekRange: '12/30 - 1/5',
    headers: ['Wed', 'Thu', 'Fri', 'Sat', 'Sun', 'Mon', 'Tue'],
  };
  const dates = getScheduleColumnDates(content, REF);
  assert.equal(dates[0], '2026-12-30');
  assert.equal(dates[2], '2027-01-01');
  assert.equal(dates.length, 7);
});

test('getScheduleColumnDates: no dates anywhere → all null', () => {
  const dates = getScheduleColumnDates(
    { weekRange: 'Weekly Schedule', headers: ['Wed', 'Thu'] },
    REF,
  );
  assert.deepEqual(dates, [null, null]);
});

test('collectSchedulePtoDays: maps PTO cells to employees and dates', () => {
  const content = {
    headers: HEADERS,
    rows: [
      { employee: 'Alice', shifts: ['9am-5pm', 'PTO', 'pto', '-', 'OFF', '-', '-'] },
      { employee: 'Bob', shifts: ['-', '-', '-', '-', '-', '-', 'PTO'] },
      { employee: 'Cara', shifts: ['9am-5pm', '-', '-', '-', '-', '-', '-'] },
      { employee: 'Ghost', shifts: ['PTO', '-', '-', '-', '-', '-', '-'] }, // not a user
    ],
  };
  const nameToId = { alice: 'u1', bob: 'u2', cara: 'u3' };
  const { coveredDates, userIds, days } = collectSchedulePtoDays(content, nameToId, REF);
  assert.equal(coveredDates.length, 7);
  assert.deepEqual(userIds.sort(), ['u1', 'u2', 'u3']);
  assert.deepEqual(days, [
    { user_id: 'u1', pto_date: '2026-12-24' },
    { user_id: 'u1', pto_date: '2026-12-25' },
    { user_id: 'u2', pto_date: '2026-12-29' },
  ]);
});

test('collectSchedulePtoDays: name match ignores case and spacing; no duplicates', () => {
  const content = {
    headers: ['Wed 12/23', 'Wed 12/23'],
    rows: [{ employee: '  ALICE ', shifts: ['PTO', 'PTO'] }],
  };
  const { days } = collectSchedulePtoDays(content, { alice: 'u1' }, REF);
  assert.deepEqual(days, [{ user_id: 'u1', pto_date: '2026-12-23' }]);
});

test('getPtoDaysLeft: 10-day default, never below zero', () => {
  assert.equal(DEFAULT_PTO_DAYS, 10);
  assert.equal(getPtoDaysLeft(10, 3), 7);
  assert.equal(getPtoDaysLeft(10, 0), 10);
  assert.equal(getPtoDaysLeft(10, 12), 0);
  assert.equal(getPtoDaysLeft(undefined, 2), 8);
  assert.equal(getPtoDaysLeft(5, 1), 4);
});

test('ptoUsedLabel: the payroll export flag', () => {
  assert.equal(ptoUsedLabel(0), '');
  assert.equal(ptoUsedLabel(undefined), '');
  assert.equal(ptoUsedLabel(1), 'PTO USED');
  assert.equal(ptoUsedLabel(3), 'PTO USED x3');
});
