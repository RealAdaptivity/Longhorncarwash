import test from 'node:test';
import assert from 'node:assert/strict';
import {
  closestYearDate,
  escHtml,
  findDoubleTapPunchIds,
  canEditSchedules,
  findTimeOffConflicts,
  punchPurgeCutoff,
  state,
  toDateKey,
} from '../modules/utils.js';

const at = (min, day = 1) => new Date(Date.UTC(2026, 11, day, 14, min)).toISOString();

test('findDoubleTapPunchIds: removes only the second of a quick repeat', () => {
  const logs = [
    { id: 1, action: 'IN', created_at: at(0) },
    { id: 2, action: 'IN', created_at: at(1) },
    { id: 3, action: 'OUT', created_at: at(30) },
    { id: 4, action: 'OUT', created_at: at(31) },
  ];
  assert.deepEqual(findDoubleTapPunchIds(logs), [2, 4]);
});

test('findDoubleTapPunchIds: keeps a next-day clock-in after a missed clock-out', () => {
  const logs = [
    { id: 1, action: 'IN', created_at: at(0, 1) },
    { id: 2, action: 'IN', created_at: at(0, 2) },
  ];
  assert.deepEqual(findDoubleTapPunchIds(logs), []);
});

test('findDoubleTapPunchIds: keeps manager punches, drops duplicate auto-sweeps', () => {
  const manager = [
    { id: 1, action: 'IN', created_at: at(0) },
    { id: 2, action: 'IN', created_at: at(1), edited_by_manager: 'Pat' },
  ];
  assert.deepEqual(findDoubleTapPunchIds(manager), []);
  const sweeps = [
    { id: 1, action: 'OUT', created_at: at(0), edited_by_manager: 'System Auto-Sweep' },
    { id: 2, action: 'OUT', created_at: at(0), edited_by_manager: 'System Auto-Sweep' },
  ];
  assert.deepEqual(findDoubleTapPunchIds(sweeps), [2]);
});

test('findTimeOffConflicts: only warns when a working day is inside the time off', () => {
  const ref = new Date(2026, 11, 28);
  const content = {
    headers: ['Wed 12/30', 'Thu 12/31', 'Fri 1/1', 'Sat 1/2', 'Sun 1/3', 'Mon 1/4', 'Tue 1/5'],
    rows: [
      { employee: 'Ann', shifts: ['7-2', '7-2', '7-2', '-', '-', '-', '-'] },
      { employee: 'Bob', shifts: ['7-2', '7-2', 'OFF', 'PTO', '-', '-', '-'] },
      { employee: 'Cy', shifts: ['7-2', '-', '-', '-', '-', '-', '-'] },
    ],
  };
  const ids = { ann: 'a', bob: 'b', cy: 'c' };
  const timeoffs = [
    { user_id: 'a', start_date: '2027-01-01', end_date: '2027-01-02' }, // works 1/1
    { user_id: 'b', start_date: '2027-01-01', end_date: '2027-01-02' }, // OFF and PTO those days
    { user_id: 'c', start_date: '2026-10-01', end_date: '2026-10-05' }, // long past
  ];
  assert.deepEqual(findTimeOffConflicts(content, timeoffs, ids, ref), ['Ann']);
});

test('closestYearDate: week ranges resolve across New Year in both directions', () => {
  assert.equal(toDateKey(closestYearDate(1, 6, new Date(2026, 11, 16))), '2027-01-06');
  assert.equal(toDateKey(closestYearDate(12, 30, new Date(2027, 0, 2))), '2026-12-30');
});

test('escHtml: neutralises markup and quotes', () => {
  assert.equal(escHtml(`<img src=x onerror="a('b')">&`), '&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;');
  assert.equal(escHtml(null), '');
});

test('punchPurgeCutoff: keeps 2 years, even if the device date is wrong', () => {
  const newest = '2028-06-15T18:00:00Z';
  const now = Date.parse('2028-06-16T18:00:00Z');
  assert.equal(toDateKey(punchPurgeCutoff(newest, now)), '2026-06-15');
  // Device thinks it's 2040: still judged by the newest punch.
  assert.equal(toDateKey(punchPurgeCutoff(newest, Date.parse('2040-01-01'))), '2026-06-15');
  // A punch stamped in the future doesn't move it forward either.
  assert.equal(toDateKey(punchPurgeCutoff('2040-01-01T18:00:00Z', now)), '2026-06-16');
  assert.equal(punchPurgeCutoff(undefined, now), null);
});

test('canEditSchedules: Supervisors can only view', () => {
  state.managerLoggedIn = true;
  state.currentManagerRole = 'Supervisor';
  assert.equal(canEditSchedules(), false);
  state.currentManagerRole = 'Site Manager';
  assert.equal(canEditSchedules(), true);
  state.managerLoggedIn = false;
  assert.equal(canEditSchedules(), false);
});
