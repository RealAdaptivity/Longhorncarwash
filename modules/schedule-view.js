// The "day columns" schedule: turns a saved schedule into one column per day.
// Pure functions only (no page or network access), so they can be unit tested.
import {
  escHtml,
  formatShiftTimes,
  getScheduleColumnDates,
  isPtoCell,
  parseShiftHours,
  parseShiftTimes,
} from './utils.js';

const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const EDGE_MINUTES = 30; // within this of the first start / last end = opens / closes

const clean = (s) => String(s ?? '').trim();
const nameKey = (s) => clean(s).toLowerCase();
const isBlank = (s) => !clean(s) || clean(s) === '-';
const isOff = (s) => isBlank(s) || clean(s).toUpperCase() === 'OFF';

/** Today's date in the shop's time zone, as 'YYYY-MM-DD'. */
export function chicagoToday(now = new Date()) {
  return now.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
}

/** "1/6 - 1/12" → "Jan 6 – 12"; anything else is shown as typed. */
export function formatWeekTitle(weekRange) {
  const raw = clean(weekRange);
  const m = raw.match(/^(\d{1,2})\/(\d{1,2})(?:\/\d+)?\s*[-–]\s*(\d{1,2})\/(\d{1,2})(?:\/\d+)?$/);
  if (!m) return raw || 'Weekly Schedule';
  const from = MONTHS[Number(m[1]) - 1];
  const to = MONTHS[Number(m[3]) - 1];
  if (!from || !to) return raw;
  return `${from} ${Number(m[2])} – ${from === to ? '' : `${to} `}${Number(m[4])}`;
}

/** "7am-2pm" → "7am – 2pm"; OC → "On call"; anything unreadable as typed. */
export function formatShiftLabel(shift) {
  const s = formatShiftTimes(shift);
  if (s === 'OC') return 'On call';
  return parseShiftTimes(s) ? s.replace('-', ' – ') : s;
}

function shiftMinutes(shift) {
  const t = parseShiftTimes(shift);
  if (!t) return null;
  const start = t.start.hour * 60 + t.start.minute;
  const end = t.end.hour * 60 + t.end.minute + (t.isOvernight ? 24 * 60 : 0);
  return { start, end };
}

/** First names, or full names where two people on the schedule share one. */
function shortNames(names) {
  const first = (n) => clean(n).split(/\s+/)[0];
  const counts = {};
  names.forEach((n) => {
    const k = first(n).toLowerCase();
    counts[k] = (counts[k] || 0) + 1;
  });
  return Object.fromEntries(
    names.map((n) => [n, counts[first(n).toLowerCase()] > 1 ? clean(n) : first(n)]),
  );
}

/** People with anything at all on this week's schedule, once each. */
export function activeRows(content) {
  const seen = new Set();
  return ((content && content.rows) || []).filter((r) => {
    const key = nameKey(r?.employee);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return (r.shifts || []).some((s) => !isBlank(s));
  });
}

/**
 * One entry per day of the schedule: who works (in start order, each marked
 * opens / midday / closes), who is on PTO and who is off.
 */
export function buildScheduleDays(content, { refDate = new Date(), today = chicagoToday() } = {}) {
  const headers = (content && content.headers) || [];
  const rows = activeRows(content);
  const short = shortNames(rows.map((r) => r.employee));
  const dates = getScheduleColumnDates(content, refDate);

  return headers.map((header, i) => {
    const date = dates[i] || null;
    const working = [];
    const pto = [];
    const off = [];
    rows.forEach((r) => {
      const shift = r.shifts?.[i];
      if (isPtoCell(shift)) pto.push(short[r.employee]);
      else if (isOff(shift)) off.push(short[r.employee]);
      else working.push({ employee: clean(r.employee), shift: clean(shift), at: shiftMinutes(shift) });
    });

    const timed = working.filter((w) => w.at);
    const firstStart = Math.min(...timed.map((w) => w.at.start));
    const lastEnd = Math.max(...timed.map((w) => w.at.end));
    working.sort((a, b) => (a.at?.start ?? 9999) - (b.at?.start ?? 9999));

    const weekday = clean(header).split(/\s+/)[0] || `Day ${i + 1}`;
    return {
      header: clean(header),
      label: date ? `${weekday} ${Number(date.slice(8))}` : clean(header) || weekday,
      date,
      isToday: !!date && date === today,
      isPast: !!date && date < today,
      working: working.map(({ employee, shift, at }) => {
        const opens = at && at.start <= firstStart + EDGE_MINUTES;
        const closes = at && at.end >= lastEnd - EDGE_MINUTES;
        const part = !at ? null : opens && closes ? 'all' : opens ? 'opens' : closes ? 'closes' : 'midday';
        return { employee, shift, time: formatShiftLabel(shift), part };
      }),
      pto,
      off,
    };
  });
}

/** Which week to open on: the one with today in it, else the next one coming, else the last. */
export function pickDefaultWeek(weeks, today = chicagoToday()) {
  const span = (w) => {
    const dates = getScheduleColumnDates(w.content, w.refDate).filter(Boolean).sort();
    return { first: dates[0] || '', last: dates[dates.length - 1] || '' };
  };
  // Where a draft and a live schedule cover the same days, open the live one.
  const ordered = [...weeks].sort((a, b) => Number(a.isDraft) - Number(b.isDraft));
  return (
    ordered.find((w) => {
      const s = span(w);
      return s.first && s.first <= today && today <= s.last;
    }) ||
    weeks.find((w) => span(w).first > today) ||
    weeks[weeks.length - 1] ||
    null
  );
}

const PART_LABELS = { opens: 'Opens', midday: 'Midday', closes: 'Closes', all: 'Open to close' };

function cardHtml(w, day, { people, me, weekRange }) {
  const info = people[nameKey(w.employee)] || {};
  const mine = !!me && nameKey(w.employee) === nameKey(me);
  const initials = w.employee
    .split(/\s+/)
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
  const avatar = info.avatar
    ? `<img class="sc-avatar" src="${escHtml(info.avatar)}" alt="">`
    : `<span class="sc-avatar" aria-hidden="true">${escHtml(initials)}</span>`;
  const tag = w.part ? `<span class="sc-tag sc-tag--${w.part}">${PART_LABELS[w.part]}</span>` : '';
  const clockedIn =
    day.isToday && info.isClockedIn ? '<span class="sc-in">Clocked in</span>' : '';
  const role = info.role ? `<span class="sc-role">${escHtml(info.role)}</span>` : '';
  const swap =
    mine && !day.isPast
      ? `<button type="button" class="sc-swap btn-request-swap" data-employee="${escHtml(w.employee)}" data-week="${escHtml(weekRange)}" data-date="${escHtml(day.date || '')}" data-shift="${escHtml(`${day.header}, ${w.time}`)}">Ask to swap</button>`
      : '';
  return `<li class="sc-card${mine ? ' sc-card--me' : ''}">
    ${avatar}
    <div class="sc-who"><span class="sc-name">${escHtml(w.employee)}${mine ? ' <span class="sc-you">(you)</span>' : ''}</span><span class="sc-time">${escHtml(w.time)}</span>${role}</div>
    <div class="sc-marks">${tag}${clockedIn}</div>
    ${swap}
  </li>`;
}

/**
 * The columns. `people` maps a lower-cased name to { role, avatar, isClockedIn };
 * `me` is the signed-in person's name, who gets a swap button on their own shifts.
 */
export function daysHtml(days, { people = {}, me = '', weekRange = '' } = {}) {
  const columns = days.map((day) => {
    const cards = day.working.length
      ? `<ul class="sc-cards">${day.working.map((w) => cardHtml(w, day, { people, me, weekRange })).join('')}</ul>`
      : '<p class="sc-empty">Nobody scheduled</p>';
    const pto = day.pto.map((n) => `<p class="sc-pto">${escHtml(n)}: PTO</p>`).join('');
    const off = day.off.length ? `<p class="sc-off">Off: ${escHtml(day.off.join(', '))}</p>` : '';
    return `<section class="sc-day${day.isToday ? ' sc-day--today' : ''}">
      <header class="sc-day-head"><h3>${day.isToday ? '<span class="sc-today-word">Today, </span>' : ''}${escHtml(day.label)}</h3><span>${day.working.length} on</span></header>
      ${cards}${pto}${off}
    </section>`;
  });
  return `<div class="sc-days" tabindex="0" role="group" aria-label="Days of the week">${columns.join('')}</div>`;
}

/** The plain grid used on paper. */
export function printTableHtml(content) {
  const headers = ((content && content.headers) || []).map((h) => `<th>${escHtml(h)}</th>`).join('');
  const rows = activeRows(content)
    .map((r) => {
      const shifts = r.shifts || [];
      const total = shifts.reduce((n, s) => n + parseShiftHours(s), 0);
      const cells = shifts.map((s) => `<td>${escHtml(s || '-')}</td>`).join('');
      return `<tr><td><strong>${escHtml(r.employee)}</strong></td>${cells}<td>${total.toFixed(1)}</td></tr>`;
    })
    .join('');
  return `<div class="schedule-print">
    <h2>Longhorn Car Wash: ${escHtml(formatWeekTitle(content && content.weekRange))}</h2>
    <table class="data-table"><thead><tr><th>Employee</th>${headers}<th>Hours</th></tr></thead><tbody>${rows}</tbody></table>
  </div>`;
}
