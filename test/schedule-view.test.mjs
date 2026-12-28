import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildScheduleDays,
  daysHtml,
  formatShiftLabel,
  formatWeekTitle,
  pickDefaultWeek,
} from '../modules/schedule-view.js';

const headers = ['Wed 12/30', 'Thu 12/31', 'Fri 1/1', 'Sat 1/2', 'Sun 1/3', 'Mon 1/4', 'Tue 1/5'];
const refDate = new Date('2026-12-26T20:00:00Z');
const week = (rows, h = headers, weekRange = '12/30 - 1/5') => ({ weekRange, headers: h, rows });
const row = (employee, ...shifts) => ({ employee, shifts: [...shifts, ...Array(7).fill('-')].slice(0, 7) });

test('formatWeekTitle spells out the months and leaves other text alone', () => {
  assert.equal(formatWeekTitle('1/6 - 1/12'), 'Jan 6 – 12');
  assert.equal(formatWeekTitle('12/30 - 1/5'), 'Dec 30 – Jan 5');
  assert.equal(formatWeekTitle('Holiday week'), 'Holiday week');
  assert.equal(formatWeekTitle('13/1 - 13/7'), '13/1 - 13/7');
  assert.equal(formatWeekTitle(''), 'Weekly Schedule');
});

test('formatShiftLabel', () => {
  assert.equal(formatShiftLabel('7am-2:30pm'), '7am – 2:30pm');
  assert.equal(formatShiftLabel('oc'), 'On call');
  assert.equal(formatShiftLabel('call Sam - maybe'), 'call Sam - maybe');
});

test('buildScheduleDays sorts the day and marks who opens and closes', () => {
  const [wed] = buildScheduleDays(
    week([
      row('Cy Low', '2pm-8pm'),
      row('Al Ito', '7am-2pm'),
      row('Bo Ray', '10am-6pm'),
      row('Di Fox', '7:30am-8pm'),
      row('Ed Poe', 'OC'),
      row('Flo Kim', 'PTO'),
      row('Gus Orr', 'OFF', '7am-2pm'),
      row('Nobody Here'),
    ]),
    { refDate, today: '2026-12-30' },
  );
  assert.deepEqual(
    wed.working.map((w) => `${w.employee}:${w.part}`),
    ['Al Ito:opens', 'Di Fox:all', 'Bo Ray:midday', 'Cy Low:closes', 'Ed Poe:null'],
  );
  assert.deepEqual(wed.pto, ['Flo']);
  assert.deepEqual(wed.off, ['Gus']); // people with no shifts all week aren't listed
  assert.equal(wed.label, 'Wed 30');
  assert.equal(wed.isToday, true);
});

test('today and past days go by date, across New Year', () => {
  const days = buildScheduleDays(week([row('Al', '7am-2pm')]), { refDate, today: '2027-01-02' });
  assert.deepEqual(
    days.map((d) => (d.isToday ? 'today' : d.isPast ? 'past' : 'next')),
    ['past', 'past', 'past', 'today', 'next', 'next', 'next'],
  );
  // The same weekday in another week is not today.
  const other = buildScheduleDays(week([row('Al', '7am-2pm')]), { refDate, today: '2027-01-09' });
  assert.ok(!other.some((d) => d.isToday));
});

test('people who share a first name are listed in full', () => {
  const [wed] = buildScheduleDays(
    week([row('Luis Ortega', '-', '7am-2pm'), row('Luis Pena', '-', '7am-2pm'), row('Mina Sato', 'PTO')]),
    { refDate, today: '2026-12-30' },
  );
  assert.deepEqual(wed.off, ['Luis Ortega', 'Luis Pena']);
  assert.deepEqual(wed.pto, ['Mina']);
});

test('pickDefaultWeek opens on this week, then the next, then the last', () => {
  const mk = (id, start, isDraft = false) => {
    const d = new Date(`${start}T12:00:00`);
    const h = Array.from({ length: 7 }, (_, i) => {
      const x = new Date(d);
      x.setDate(d.getDate() + i);
      return `Day ${x.getMonth() + 1}/${x.getDate()}`;
    });
    return { id, isDraft, refDate: d, content: week([], h) };
  };
  const all = [mk('a', '2026-12-23'), mk('b', '2026-12-30'), mk('c', '2027-01-06')];
  assert.equal(pickDefaultWeek(all, '2026-12-28').id, 'a');
  assert.equal(pickDefaultWeek(all, '2027-01-05').id, 'b');
  assert.equal(pickDefaultWeek(all, '2026-12-01').id, 'a');
  assert.equal(pickDefaultWeek(all, '2027-03-01').id, 'c');
  const both = [mk('draft', '2026-12-23', true), mk('live', '2026-12-23')];
  assert.equal(pickDefaultWeek(both, '2026-12-28').id, 'live');
  assert.equal(pickDefaultWeek([], '2026-12-28'), null);
});

test('daysHtml escapes names and offers a swap only on your own coming shifts', () => {
  const content = week([row('<img src=x>', '7am-2pm', '7am-2pm'), row('Al', '7am-2pm', '7am-2pm')]);
  const days = buildScheduleDays(content, { refDate, today: '2026-12-31' });
  const html = daysHtml(days, { me: 'al', weekRange: content.weekRange });
  assert.ok(!html.includes('<img src=x>'));
  assert.deepEqual([...html.matchAll(/data-date="([^"]+)"/g)].map((m) => m[1]), ['2026-12-31']);
  assert.ok(!daysHtml(days).includes('btn-request-swap'));
});
