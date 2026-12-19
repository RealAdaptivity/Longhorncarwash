import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  PTO_ANNUAL_DAYS,
  isPtoCell,
  toDateKey,
  parseLocalDate,
  getScheduleColumnDates,
  collectSchedulePtoDays,
  getPtoPeriod,
  getPtoSummary,
  ptoUsedLabel,
  ptoEarliestPlannedStart,
  ptoNoticeDays,
  ptoNoticeOk,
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

const ymd = (d) => toDateKey(d);

test('getPtoPeriod: nothing before 90 days', () => {
  const p = getPtoPeriod('2026-10-01', new Date(2026, 11, 19)); // day 79
  assert.equal(p.earned, 0);
  assert.equal(p.firstYear, true);
  assert.equal(ymd(p.start), '2026-10-01');
  assert.equal(ymd(p.end), '2027-10-01');
  assert.equal(ymd(p.nextGrant.date), '2026-12-30'); // day 90
  assert.equal(p.nextGrant.days, 5);
});

test('getPtoPeriod: 5 days from day 90, 10 from 6 months', () => {
  assert.equal(getPtoPeriod('2026-10-01', new Date(2026, 11, 29)).earned, 0); // day 89
  assert.equal(getPtoPeriod('2026-10-01', new Date(2026, 11, 30)).earned, 5); // day 90
  const atFive = getPtoPeriod('2026-10-01', new Date(2027, 2, 31));
  assert.equal(atFive.earned, 5);
  assert.equal(ymd(atFive.nextGrant.date), '2027-04-01');
  const atTen = getPtoPeriod('2026-10-01', new Date(2027, 3, 1)); // 6 months
  assert.equal(atTen.earned, 10);
  assert.equal(ymd(atTen.nextGrant.date), '2027-10-01');
  assert.equal(atTen.nextGrant.reset, true);
});

test('getPtoPeriod: every anniversary resets to 10 for the next year', () => {
  const p = getPtoPeriod('2024-03-04', new Date(2026, 11, 19));
  assert.equal(p.earned, PTO_ANNUAL_DAYS);
  assert.equal(p.firstYear, false);
  assert.equal(ymd(p.start), '2026-03-04');
  assert.equal(ymd(p.end), '2027-03-04');
  // The anniversary day itself starts the new year.
  assert.equal(ymd(getPtoPeriod('2024-03-04', new Date(2027, 2, 4)).start), '2027-03-04');
  assert.equal(ymd(getPtoPeriod('2024-03-04', new Date(2027, 2, 3)).start), '2026-03-04');
});

test('getPtoPeriod: month-end and leap-day start dates', () => {
  // Aug 31 + 6 months → Feb 28
  assert.equal(getPtoPeriod('2026-08-31', new Date(2027, 1, 27)).earned, 5);
  assert.equal(getPtoPeriod('2026-08-31', new Date(2027, 1, 28)).earned, 10);
  // Feb 29 hire → anniversary Feb 28 in non-leap years
  assert.equal(ymd(getPtoPeriod('2024-02-29', new Date(2026, 5, 1)).start), '2026-02-28');
});

test('getPtoPeriod: future start date earns nothing yet', () => {
  const p = getPtoPeriod('2027-01-15', new Date(2026, 11, 19));
  assert.equal(p.earned, 0);
  assert.equal(ymd(p.start), '2027-01-15');
});

test('getPtoPeriod: no start date → calendar year with 10 days', () => {
  const p = getPtoPeriod(null, new Date(2026, 11, 19));
  assert.equal(p.hasStartDate, false);
  assert.equal(p.earned, 10);
  assert.equal(ymd(p.start), '2026-01-01');
  assert.equal(ymd(p.end), '2027-01-01');
});

test('getPtoSummary: earned + manager adjustments − PTO used this PTO year', () => {
  const s = getPtoSummary({
    hireDate: '2024-03-04',
    ptoDates: ['2026-03-03', '2026-03-04', '2026-07-10', '2027-01-02', '2027-03-04'],
    adjustments: [
      { days: 2, created_at: '2026-05-01T15:00:00Z' },
      { days: -1, created_at: '2026-06-01T15:00:00Z' },
      { days: 5, created_at: '2025-12-01T15:00:00Z' }, // previous PTO year
    ],
    asOf: new Date(2026, 11, 19),
  });
  assert.equal(s.used, 3); // 3/4, 7/10 and the already-scheduled 1/2
  assert.equal(s.adjusted, 1);
  assert.equal(s.left, 10 + 1 - 3);
});

test('getPtoSummary: can go negative when over-scheduled', () => {
  const s = getPtoSummary({
    hireDate: '2026-10-01',
    ptoDates: ['2027-01-05'],
    asOf: new Date(2026, 11, 30), // day 90 → 5 earned
  });
  assert.equal(s.left, 4);
  const early = getPtoSummary({
    hireDate: '2026-10-01',
    ptoDates: ['2026-12-01'],
    asOf: new Date(2026, 11, 1),
  });
  assert.equal(early.left, -1);
});

test('ptoUsedLabel: the payroll export flag', () => {
  assert.equal(ptoUsedLabel(0), '');
  assert.equal(ptoUsedLabel(undefined), '');
  assert.equal(ptoUsedLabel(1), 'PTO USED');
  assert.equal(ptoUsedLabel(3), 'PTO USED x3');
});

test('ptoNoticeOk: planned PTO needs 2 weeks notice, sick and rain days do not', () => {
  const asked = new Date(2026, 11, 19, 21, 30); // evening of Dec 19
  assert.equal(ptoNoticeDays('2027-01-02', asked), 14);
  assert.equal(ptoNoticeOk('Planned', '2027-01-02', asked), true); // exactly 14 days
  assert.equal(ptoNoticeOk('Planned', '2027-01-01', asked), false); // 13 days
  assert.equal(ptoNoticeOk(null, '2027-01-01', asked), false); // no reason = planned
  assert.equal(ptoNoticeOk('Sick Day', '2026-12-19', asked), true);
  assert.equal(ptoNoticeOk('Rain Day', '2026-12-20', asked), true);
  assert.equal(ptoNoticeOk('Sick Day', '2026-12-18', asked), true); // after the fact
  assert.equal(ptoNoticeOk('Planned', 'not a date', asked), false);
  const earliest = ptoEarliestPlannedStart(asked);
  assert.deepEqual([earliest.getFullYear(), earliest.getMonth(), earliest.getDate()], [2027, 0, 2]);
});
