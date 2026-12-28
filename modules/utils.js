// Shared mutable application state
export const state = {
  currentPin: '',
  currentUser: null,
  managerLoggedIn: false,
  currentManager: null,
  currentManagerRole: null,
  pending2FAUser: null,
  pendingLoginTarget: 'manager',
  employeeMap: {},
  // Structured payroll rows for the CSV exports (rebuilt by loadTimesheets).
  biweeklyPayrollRows: [],
  monthlyPayrollRows: [],
  currentPortalEmployee: null,
  // Logged-in employee's PTO standing (getPtoSummary) and days in pending PTO requests.
  portalPto: null,
  portalPtoPending: 0,
  selectedEmployeeForLogs: null,
  editingScheduleId: null,
  // Publish state of the schedule currently open in the editor ('pending' or
  // 'published'), so a save knows whether it should notify employees. Null when
  // creating a brand-new draft.
  editingScheduleStatus: null,
  // Snapshot of the schedule editor taken when editing begins, so a save that
  // changes nothing can skip re-notifying employees.
  editingScheduleOriginalContent: null,
  editingChecklistId: null,
  currentEditingPunchId: null,
  activeAnnouncement: null,
  cameraStream: null,
  idleTimeout: null,
  laborHoursChart: null,
  statusDistributionChart: null,
  dailyRevenueGoal: 0,
  laborCostGoalPercent: 25,
  CAR_WASH_LAT: 33.06734,
  CAR_WASH_LON: -97.29654,
  ALLOWED_RADIUS_METERS: 100,
  GEOFENCE_ENABLED: true,
  ANTI_BUDDY_ENABLED: true,
  EARLY_CLOCKIN_BLOCK_ENABLED: true,
  customPayrollFormat: { current: '', next: '' },
  comm_single_good: 50,
  comm_single_better: 100,
  comm_single_best: 150,
  comm_membership_good: 200,
  comm_membership_better: 300,
  comm_membership_best: 400,
  // Resolves once fetchSettings() has finished loading remote settings (geofence
  // radius, WiFi lock, etc.) into state. Punch flows await this so the first
  // punch after page load doesn't run against the hardcoded defaults.
  settingsReady: Promise.resolve(),
};

// Actions that mean the employee is currently on the clock (working or on a
// paid break that still counts as "in"). Kept here so the timeclock UI, the
// punch validator, and the auto-sweep all agree on what "clocked in" means.
const CLOCKED_IN_ACTIONS = ['IN', 'END_LUNCH', 'CLOCK_IN'];
const CLOCKED_OUT_ACTIONS = ['OUT', 'CLOCK_OUT'];

/** Label written on forced clock-outs from performMidnightSweep. */
export const SYSTEM_AUTO_SWEEP_LABEL = 'System Auto-Sweep';

/**
 * Non-punch marker inserted when a manager deletes a System Auto-Sweep OUT.
 * Prevents the hourly sweep from recreating the OUT for that same open IN.
 * Ignored by hours math and punch-status queries (not a PUNCH_ACTION).
 */
export const AUTO_SWEEP_CLEARED_ACTION = 'AUTO_SWEEP_CLEARED';

/** Build the time_logs row that suppresses re-sweep after a manager delete. */
export function buildAutoSweepClearedRow(userId, openInCreatedAt) {
  const inMs = new Date(openInCreatedAt).getTime();
  return {
    user_id: userId,
    action: AUTO_SWEEP_CLEARED_ACTION,
    // Place just after the IN so "cleared after this open punch" checks match.
    created_at: new Date(inMs + 1000).toISOString(),
    edited_by_manager: 'Manager cleared auto-sweep',
  };
}

// Two identical punches this close together are a double-tap, not a new shift.
const DOUBLE_TAP_MS = 2 * 60 * 1000;

/**
 * Ids of accidental double-tap punches (the later IN of IN+IN, or the later OUT
 * of OUT+OUT, within two minutes). `logs` must be oldest first. Repeats further
 * apart are real punches with a missing one between them, so they are kept, as
 * is anything a manager added or edited.
 */
export function findDoubleTapPunchIds(logs) {
  const kind = (a) =>
    a === 'IN' || a === 'CLOCK_IN' ? 'IN' : a === 'OUT' || a === 'CLOCK_OUT' ? 'OUT' : a;
  const ids = [];
  let kept = null;
  (logs || []).forEach((log) => {
    const k = kind(log.action);
    const byManager = log.edited_by_manager && log.edited_by_manager !== SYSTEM_AUTO_SWEEP_LABEL;
    const isRepeat =
      kept &&
      (k === 'IN' || k === 'OUT') &&
      kind(kept.action) === k &&
      new Date(log.created_at).getTime() - new Date(kept.created_at).getTime() <= DOUBLE_TAP_MS;
    if (isRepeat && !byManager) ids.push(log.id);
    else kept = log;
  });
  return ids;
}

/** Escape text before placing it in innerHTML or a double-quoted attribute. */
export function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Pure validator for a punch transition. Given the employee's last recorded
// action (or null/undefined if they have none) and the action they're
// attempting, returns a human-readable error string if the transition is
// invalid, or null if it's allowed. Shared by the online and offline punch
// paths so both enforce the same rules.
export function getPunchTransitionError(lastAction, action) {
  if (lastAction === null || lastAction === undefined) {
    return action === 'IN' ? null : 'You must clock in first.';
  }
  const isIn = CLOCKED_IN_ACTIONS.includes(lastAction);
  const isOut = CLOCKED_OUT_ACTIONS.includes(lastAction);
  const isLunch = lastAction === 'START_LUNCH';

  if (action === 'IN' && isIn) return 'You are already clocked in.';
  if (action === 'OUT' && isOut) return 'You are already clocked out.';
  if (action === 'START_LUNCH' && isLunch) return 'You are already on lunch.';
  if (action === 'END_LUNCH' && !isLunch) return 'You must be on lunch to end lunch.';
  if ((action === 'START_LUNCH' || action === 'OUT') && !isIn && !isLunch) {
    return 'You must clock in first.';
  }
  return null;
}

// The punch types an employee can file a missed-punch request for.
export const MISSED_PUNCH_ACTIONS = ['IN', 'OUT', 'START_LUNCH', 'END_LUNCH'];

// How far back a missed-punch request may reach. Older corrections go through a
// manager directly rather than the self-service request flow.
const MISSED_PUNCH_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

// Pure validator for a missed-punch request. Returns an error string if the
// request is invalid, or null if it's acceptable. `now` is injectable for tests.
export function getMissedPunchRequestError(action, when, now = new Date()) {
  if (!MISSED_PUNCH_ACTIONS.includes(action)) return 'Choose which punch you missed.';
  const t = when instanceof Date ? when : new Date(when);
  if (isNaN(t.getTime())) return 'Enter a valid date and time.';
  // Allow a minute of slack for clock skew between the device and server.
  if (t.getTime() > now.getTime() + 60 * 1000) {
    return "The punch time can't be in the future.";
  }
  if (now.getTime() - t.getTime() > MISSED_PUNCH_MAX_AGE_MS) {
    return 'Requests are limited to the last 30 days. Ask a manager to add older punches.';
  }
  return null;
}

// --- Toast ---
export function showToast(msg, type = 'success') {
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.textContent = msg;
  if (type === 'error') {
    toast.style.backgroundColor = 'var(--danger)';
  } else if (type === 'warning') {
    toast.style.backgroundColor = '#f39c12';
  } else {
    toast.style.backgroundColor = 'var(--primary)';
  }
  toast.classList.remove('hidden');
  setTimeout(() => toast.classList.add('hidden'), 3000);
}

/**
 * In-app confirm dialog. Prefer this over window.confirm() —
 * Chromium/Electron's "Prevent this page from creating additional dialogs"
 * checkbox makes later confirm() calls always return false.
 */
export function confirmAppDialog({
  title = 'Confirm',
  message = 'Are you sure?',
  confirmLabel = 'Confirm',
  tone = 'danger',
} = {}) {
  return new Promise((resolve) => {
    const modal = document.getElementById('modal-confirm');
    const titleEl = document.getElementById('confirm-title');
    const msgEl = document.getElementById('confirm-message');
    const btnOk = document.getElementById('btn-confirm-ok');
    const btnCancel = document.getElementById('btn-confirm-cancel');
    if (!modal || !btnOk || !btnCancel) {
      resolve(window.confirm(message));
      return;
    }

    if (titleEl) titleEl.textContent = title;
    if (msgEl) msgEl.textContent = message;
    btnOk.textContent = confirmLabel;
    btnOk.classList.remove('btn-danger', 'btn-primary');
    btnOk.classList.add(tone === 'primary' ? 'btn-primary' : 'btn-danger');

    if (modal.parentElement !== document.body) document.body.appendChild(modal);

    const finish = (ok) => {
      modal.classList.add('hidden');
      btnOk.removeEventListener('click', onOk);
      btnCancel.removeEventListener('click', onCancel);
      modal.removeEventListener('click', onBackdrop);
      resolve(ok);
    };
    const onOk = () => finish(true);
    const onCancel = () => finish(false);
    const onBackdrop = (e) => {
      if (e.target === modal) finish(false);
    };

    btnOk.addEventListener('click', onOk);
    btnCancel.addEventListener('click', onCancel);
    modal.addEventListener('click', onBackdrop);
    modal.classList.remove('hidden');
  });
}

// --- Date Utilities ---
export function getStartOfWeek() {
  const d = new Date();
  const day = d.getDay();
  const diffToWed = day >= 3 ? day - 3 : day + 4;
  const wednesday = new Date(d.setDate(d.getDate() - diffToWed));
  wednesday.setHours(0, 0, 0, 0);
  return wednesday;
}

export function getBiweeklyWeeks(date) {
  // Delay the cycle calculation by 24 hours so that if today is Wednesday,
  // we still show the previous cycle until midnight (end of Wednesday).
  const effectiveDate = new Date(date.getTime() - 24 * 60 * 60 * 1000);

  // Anchor on Wednesday June 17, 2026 — each week runs Wed–Tue (ends Tuesday midnight),
  // the 14-day cycle resets Wednesday, and payday is the Friday after the cycle ends.
  const anchor = new Date(2026, 5, 17);
  anchor.setHours(0, 0, 0, 0);

  // Use UTC day arithmetic to avoid DST drift
  const utcDate = Date.UTC(
    effectiveDate.getFullYear(),
    effectiveDate.getMonth(),
    effectiveDate.getDate(),
  );
  const utcAnchor = Date.UTC(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
  const diffDays = Math.floor((utcDate - utcAnchor) / (24 * 60 * 60 * 1000));
  const cycleIndex = Math.floor(diffDays / 14);

  const week1Start = new Date(anchor);
  week1Start.setDate(anchor.getDate() + cycleIndex * 14);
  week1Start.setHours(0, 0, 0, 0);

  const week2Start = new Date(week1Start);
  week2Start.setDate(week1Start.getDate() + 7);
  week2Start.setHours(0, 0, 0, 0);

  return { week1Start, week2Start };
}

export function formatNameLastFirst(fullName) {
  if (!fullName) return '';
  if (fullName.includes(',')) return fullName;
  const parts = fullName.trim().split(/\s+/);
  if (parts.length < 2) return fullName;
  const lastName = parts.pop();
  return `${lastName}, ${parts.join(' ')}`;
}

// --- Calculation Utilities ---
export function calculateTotalHoursForLogs(logsArray) {
  let totalMs = 0;
  let currentStatus = 'OUT';
  let lastIn = null;
  logsArray.forEach((log) => {
    if (log.action === 'TIMESHEET_APPROVED') return;
    const time = new Date(log.created_at).getTime();
    if (log.action === 'IN' || log.action === 'END_LUNCH' || log.action === 'CLOCK_IN') {
      currentStatus = 'IN';
      lastIn = time;
    } else if (log.action === 'OUT' || log.action === 'START_LUNCH' || log.action === 'CLOCK_OUT') {
      if (currentStatus === 'IN' && lastIn) totalMs += time - lastIn;
      currentStatus = 'OUT';
    }
  });
  return totalMs / (1000 * 60 * 60);
}

export function calculateEstimatedTaxes(grossPay, taxStatus, isSalary, payPeriod = 26) {
  if (!grossPay || grossPay <= 0) return 0;
  const annualGross = isSalary ? grossPay : grossPay * payPeriod;
  const ficaTaxAnnual = annualGross * 0.0765;

  let standardDeduction = 14600;
  let brackets = [
    { limit: 11600, rate: 0.1 },
    { limit: 47150, rate: 0.12 },
    { limit: 100525, rate: 0.22 },
    { limit: 191950, rate: 0.24 },
    { limit: 243725, rate: 0.32 },
    { limit: 609350, rate: 0.35 },
    { limit: Infinity, rate: 0.37 },
  ];

  if (taxStatus === 'Married Filing Jointly') {
    standardDeduction = 29200;
    brackets = [
      { limit: 23200, rate: 0.1 },
      { limit: 94300, rate: 0.12 },
      { limit: 201050, rate: 0.22 },
      { limit: 383900, rate: 0.24 },
      { limit: 487450, rate: 0.32 },
      { limit: 731200, rate: 0.35 },
      { limit: Infinity, rate: 0.37 },
    ];
  } else if (taxStatus === 'Head of Household') {
    standardDeduction = 21900;
    brackets = [
      { limit: 16550, rate: 0.1 },
      { limit: 63100, rate: 0.12 },
      { limit: 100500, rate: 0.22 },
      { limit: 191950, rate: 0.24 },
      { limit: 243700, rate: 0.32 },
      { limit: 609350, rate: 0.35 },
      { limit: Infinity, rate: 0.37 },
    ];
  }

  const taxableIncome = Math.max(0, annualGross - standardDeduction);
  let federalTaxAnnual = 0;
  let previousLimit = 0;
  for (const bracket of brackets) {
    if (taxableIncome <= previousLimit) break;
    const amt = Math.min(taxableIncome - previousLimit, bracket.limit - previousLimit);
    federalTaxAnnual += amt * bracket.rate;
    previousLimit = bracket.limit;
  }

  const totalAnnualTax = ficaTaxAnnual + federalTaxAnnual;
  return isSalary ? totalAnnualTax : totalAnnualTax / payPeriod;
}

export function calculatePayWithOvertime(weekHrsArray, rate) {
  let total = 0;
  for (const hrs of weekHrsArray) {
    total += Math.min(40, hrs) * rate + Math.max(0, hrs - 40) * rate * 1.5;
  }
  return total;
}

// --- Paid Time Off (PTO) ---
// PTO is counted in days and earned from the employee's start date
// (users.hire_date):
//   * 90 days after starting  → 5 days
//   * 6 months after starting → 5 more (10 total for the first year)
//   * every hire anniversary  → back to 10 (unused days don't carry over)
// Managers can add or take away days (pto_adjustments); those count toward the
// current anniversary year. Without a start date the calendar year is used
// with the full 10 days. A PTO day is used by typing "PTO" into the employee's
// day on the schedule; saving the schedule records it in pto_days.

export const PTO_ANNUAL_DAYS = 10;
export const PTO_FIRST_GRANT_DAYS = 5; // after 90 days
export const PTO_SECOND_GRANT_DAYS = 5; // after 6 months
const PTO_FIRST_GRANT_AFTER_DAYS = 90;
const PTO_SECOND_GRANT_AFTER_MONTHS = 6;
export const PTO_CELL = 'PTO';

export function isPtoCell(val) {
  return typeof val === 'string' && val.trim().toUpperCase() === PTO_CELL;
}

/** Local calendar date as 'YYYY-MM-DD'. */
export function toDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Parse a 'YYYY-MM-DD' date column as local midnight (not UTC midnight). */
export function parseLocalDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr || ''));
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/**
 * Turn a month/day (from a header like "Wed 1/6") into a full date. Headers
 * carry no year, so pick the year that puts the day closest to `refDate` —
 * a schedule is always written within a few weeks of the days it covers.
 */
export function closestYearDate(month, day, refDate) {
  const ref = refDate.getTime();
  let best = null;
  for (const y of [refDate.getFullYear() - 1, refDate.getFullYear(), refDate.getFullYear() + 1]) {
    const d = new Date(y, month - 1, day);
    if (d.getMonth() !== month - 1) continue; // e.g. 2/29 in a non-leap year
    if (!best || Math.abs(d.getTime() - ref) < Math.abs(best.getTime() - ref)) best = d;
  }
  return best;
}

/**
 * The calendar date ('YYYY-MM-DD') of each schedule column, or null where it
 * can't be told. Uses the dated headers ("Wed 1/6"); if the headers have no
 * dates, counts forward from the start of the week range ("1/6 - 1/12").
 */
export function getScheduleColumnDates(content, refDate = new Date()) {
  const headers = (content && content.headers) || [];
  const fromHeaders = headers.map((h) => {
    const m = String(h ?? '').match(/(\d{1,2})\/(\d{1,2})/);
    const d = m ? closestYearDate(Number(m[1]), Number(m[2]), refDate) : null;
    return d ? toDateKey(d) : null;
  });
  if (fromHeaders.some(Boolean)) return fromHeaders;

  const m = String((content && content.weekRange) || '').match(/(\d{1,2})\/(\d{1,2})/);
  const start = m ? closestYearDate(Number(m[1]), Number(m[2]), refDate) : null;
  const count = headers.length || 7;
  return Array.from({ length: count }, (_, i) => {
    if (!start) return null;
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    return toDateKey(d);
  });
}

/**
 * PTO days a schedule assigns. `nameToId` maps a lower-cased employee name to
 * their user id. Returns the dates the schedule covers, the employees listed
 * on it (so a save can clear PTO that was removed), and the PTO days to keep.
 */
export function collectSchedulePtoDays(content, nameToId, refDate = new Date()) {
  const dates = getScheduleColumnDates(content, refDate);
  const coveredDates = [...new Set(dates.filter(Boolean))];
  const userIds = new Set();
  const days = [];
  const seen = new Set();
  ((content && content.rows) || []).forEach((row) => {
    const userId = nameToId[String(row.employee || '').trim().toLowerCase()];
    if (!userId) return;
    userIds.add(userId);
    (row.shifts || []).forEach((cell, i) => {
      if (!isPtoCell(cell) || !dates[i]) return;
      const key = `${userId}|${dates[i]}`;
      if (seen.has(key)) return;
      seen.add(key);
      days.push({ user_id: userId, pto_date: dates[i] });
    });
  });
  return { coveredDates, userIds: [...userIds], days };
}

// Add whole months/years, landing on the last day of the month when the day
// doesn't exist (e.g. Aug 31 + 6 months → Feb 28/29, Feb 29 + 1 year → Feb 28).
function addMonthsClamped(date, months) {
  const y = date.getFullYear();
  const m = date.getMonth() + months;
  const lastDay = new Date(y, m + 1, 0).getDate();
  return new Date(y, m, Math.min(date.getDate(), lastDay));
}

/**
 * The PTO year that `asOf` falls in and the days earned in it so far.
 * Returns { start, end (exclusive), earned, firstYear, hasStartDate,
 * nextGrant: { date, days, reset } | null }. Dates are local midnight.
 */
export function getPtoPeriod(hireDate, asOf = new Date()) {
  const hire = hireDate instanceof Date ? hireDate : parseLocalDate(hireDate);
  const day = new Date(asOf.getFullYear(), asOf.getMonth(), asOf.getDate());

  if (!hire) {
    const start = new Date(day.getFullYear(), 0, 1);
    const end = new Date(day.getFullYear() + 1, 0, 1);
    return {
      start,
      end,
      earned: PTO_ANNUAL_DAYS,
      firstYear: false,
      hasStartDate: false,
      nextGrant: { date: end, days: PTO_ANNUAL_DAYS, reset: true },
    };
  }

  let years = 0;
  while (addMonthsClamped(hire, 12 * (years + 1)) <= day) years += 1;
  const start = addMonthsClamped(hire, 12 * years);
  const end = addMonthsClamped(hire, 12 * (years + 1));

  if (years >= 1) {
    return {
      start,
      end,
      earned: PTO_ANNUAL_DAYS,
      firstYear: false,
      hasStartDate: true,
      nextGrant: { date: end, days: PTO_ANNUAL_DAYS, reset: true },
    };
  }

  // First year (also covers a start date that hasn't arrived yet).
  const firstGrant = new Date(hire);
  firstGrant.setDate(hire.getDate() + PTO_FIRST_GRANT_AFTER_DAYS);
  const secondGrant = addMonthsClamped(hire, PTO_SECOND_GRANT_AFTER_MONTHS);
  let earned = 0;
  let nextGrant = { date: firstGrant, days: PTO_FIRST_GRANT_DAYS, reset: false };
  if (day >= secondGrant) {
    earned = PTO_FIRST_GRANT_DAYS + PTO_SECOND_GRANT_DAYS;
    nextGrant = { date: end, days: PTO_ANNUAL_DAYS, reset: true };
  } else if (day >= firstGrant) {
    earned = PTO_FIRST_GRANT_DAYS;
    nextGrant = { date: secondGrant, days: PTO_SECOND_GRANT_DAYS, reset: false };
  }
  return { start, end, earned, firstYear: true, hasStartDate: true, nextGrant };
}

/**
 * PTO standing for one employee in the PTO year containing `asOf`.
 * ptoDates: 'YYYY-MM-DD' days used (any range — only this PTO year counts,
 * including PTO already scheduled later in it). adjustments: [{ days,
 * created_at }] from managers. left = earned + adjusted − used (can go
 * negative if a manager over-schedules).
 */
export function getPtoSummary({ hireDate, ptoDates = [], adjustments = [], asOf = new Date() }) {
  const period = getPtoPeriod(hireDate, asOf);
  const startMs = period.start.getTime();
  const endMs = period.end.getTime();
  const inPeriod = (t) => t >= startMs && t < endMs;
  const used = ptoDates.filter((d) => {
    const dt = parseLocalDate(d);
    return dt && inPeriod(dt.getTime());
  }).length;
  const adjusted = adjustments
    .filter((a) => inPeriod(new Date(a.created_at).getTime()))
    .reduce((sum, a) => sum + (Number(a.days) || 0), 0);
  return { ...period, used, adjusted, left: period.earned + adjusted - used };
}

/** Planned PTO must be asked for this many days ahead; sick and rain days are exempt. */
export const PTO_NOTICE_DAYS = 14;
export const PTO_REASONS = ['Planned', 'Sick Day', 'Rain Day'];

/** Earliest start date (local midnight) for planned PTO asked for on `requestedOn`. */
export function ptoEarliestPlannedStart(requestedOn = new Date()) {
  const d = new Date(requestedOn.getFullYear(), requestedOn.getMonth(), requestedOn.getDate());
  d.setDate(d.getDate() + PTO_NOTICE_DAYS);
  return d;
}

/** Whole calendar days between the day a request was made and its start date. */
export function ptoNoticeDays(startDate, requestedOn = new Date()) {
  const start = parseLocalDate(startDate);
  if (!start) return 0;
  const asked = new Date(requestedOn.getFullYear(), requestedOn.getMonth(), requestedOn.getDate());
  return Math.round((start - asked) / 86400000);
}

/**
 * Whether a PTO request counts as PTO: sick days and rain days always do;
 * planned PTO (or no reason given) only with at least 2 weeks' notice.
 */
export function ptoNoticeOk(reason, startDate, requestedOn = new Date()) {
  if (reason === 'Sick Day' || reason === 'Rain Day') return true;
  return ptoNoticeDays(startDate, requestedOn) >= PTO_NOTICE_DAYS;
}

/**
 * Employees this schedule has working on a day they have approved time off.
 * Only the actual dates count: OFF, OC, PTO and blank cells aren't conflicts,
 * and neither is time off in some other week.
 * `timeoffs` rows: { user_id, start_date, end_date }.
 */
export function findTimeOffConflicts(content, timeoffs, nameToId, refDate = new Date()) {
  const dates = getScheduleColumnDates(content, refDate);
  const names = [];
  ((content && content.rows) || []).forEach((row) => {
    const userId = nameToId[String(row.employee || '').trim().toLowerCase()];
    if (!userId) return;
    const clash = (row.shifts || []).some((cell, i) => {
      const val = String(cell ?? '').trim().toUpperCase();
      if (!dates[i] || !val || ['-', 'OFF', 'OC', PTO_CELL].includes(val)) return false;
      return (timeoffs || []).some(
        (t) =>
          t.user_id === userId &&
          dates[i] >= String(t.start_date).slice(0, 10) &&
          dates[i] <= String(t.end_date).slice(0, 10),
      );
    });
    if (clash) names.push(row.employee);
  });
  return names;
}

/** Every 'YYYY-MM-DD' from start to end inclusive ([] if out of order). */
export function listDatesInclusive(startStr, endStr) {
  const start = parseLocalDate(startStr);
  const end = parseLocalDate(endStr || startStr);
  if (!start || !end || end < start) return [];
  const out = [];
  for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) out.push(toDateKey(d));
  return out;
}

/** Payroll export flag: '' when no PTO, 'PTO USED', or 'PTO USED x2' etc. */
export function ptoUsedLabel(daysUsed) {
  const n = Number(daysUsed) || 0;
  if (n <= 0) return '';
  return n === 1 ? 'PTO USED' : `PTO USED x${n}`;
}

// --- Geolocation ---
// A reading fuzzier than this is treated as unusable regardless of the geofence
// radius. Decoupled from the radius so a tight geofence doesn't reject normal
// phone GPS (which is typically accurate to ~5-65 m but can drift indoors).
const MAX_GPS_ACCURACY_METERS = 150;

export function getDistanceInMeters(lat1, lon1, lat2, lon2) {
  const R = 6371e3;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function checkLocation() {
  return new Promise((resolve, reject) => {
    if (!state.GEOFENCE_ENABLED) {
      resolve(null);
      return;
    }
    if (!navigator.geolocation) {
      reject(new Error('Geolocation is not supported by your browser.'));
      return;
    }
    showToast('Verifying your location...');
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const { latitude, longitude, accuracy } = position.coords;
        // GPS accuracy (how fuzzy the reading is) and the geofence radius (how
        // close to the site you must be) are independent concepts — the old
        // code compared accuracy directly against the radius, so tightening the
        // radius would start rejecting normal punches as "signal too weak."
        // Gate weak signal on its own threshold, never stricter than the radius.
        const accuracyLimit = Math.max(state.ALLOWED_RADIUS_METERS, MAX_GPS_ACCURACY_METERS);
        if (accuracy > accuracyLimit) {
          const accFt = Math.round(accuracy * 3.28084);
          reject(
            new Error(
              `GPS signal too weak to verify location (accuracy: ~${accFt} ft). Step outside and try again.`,
            ),
          );
          return;
        }
        const dist = getDistanceInMeters(
          state.CAR_WASH_LAT,
          state.CAR_WASH_LON,
          latitude,
          longitude,
        );
        // Give the reading the benefit of its own accuracy margin: allow the
        // punch if the employee could plausibly be within the radius.
        if (dist - accuracy <= state.ALLOWED_RADIUS_METERS) {
          resolve({ lat: latitude, lon: longitude, accuracy });
        } else {
          const feetAway = Math.round(dist * 3.28084);
          reject(new Error(`You are too far away! (${feetAway} feet from the site)`));
        }
      },
      (error) => {
        const msgs = {
          1: 'Please allow location access to clock in.',
          2: 'Location unavailable (GPS signal lost).',
          3: 'Location request timed out.',
        };
        reject(new Error(msgs[error.code] || 'Could not get location.'));
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 },
    );
  });
}

// --- Schedule Parsing ---
// Store hours (America/Chicago): Mon–Sat 7am–8pm, Sunday 7am–6pm.
// Schedule cells are often typed without am/pm ("7-8", "1-8", "10-6").
export const STORE_OPEN_HOUR = 7;
export const STORE_CLOSE_HOUR_WEEKDAY = 20; // 8pm
export const STORE_CLOSE_HOUR_SUNDAY = 18; // 6pm

function parseShiftTimePart(timeStr) {
  let t = String(timeStr || '')
    .toLowerCase()
    .replace(/\s+/g, '');
  if (!t) return null;
  const isPM = t.includes('pm') || (t.endsWith('p') && !t.endsWith('am'));
  const isAM = t.includes('am') || (t.endsWith('a') && !t.includes('pm'));
  t = t.replace(/[a-z]/g, '');
  const [hStr, mStr] = t.split(':');
  const h = parseInt(hStr, 10);
  let m = parseInt(mStr || '0', 10);
  if (isNaN(h)) return null;
  if (isNaN(m)) m = 0;
  return { hour: h, minute: m, explicitAmPm: isAM || isPM, isAM, isPM };
}

function applyExplicitAmPm(part) {
  let h = part.hour;
  if (part.isPM && h !== 12) h += 12;
  if (part.isAM && h === 12) h = 0;
  return h;
}

function inferBareEndHour(startH, endH) {
  if (endH <= startH) return endH + 12;
  if (endH - startH <= 5 && endH <= 11) return endH + 12;
  return endH;
}

/**
 * Resolve a shift string into 24h start/end.
 * Bare afternoon forms like "1-8" / "2-8" mean 1pm–8pm (not 1am–8am).
 */
export function parseShiftTimes(shiftStr) {
  if (!shiftStr || typeof shiftStr !== 'string') return null;
  const s = shiftStr.trim();
  if (!s || s === '-' || s.toUpperCase() === 'OFF' || s.toUpperCase() === 'OC') return null;
  const parts = s.split(/\s*[-–]\s*/);
  if (parts.length < 2) return null;

  const startPart = parseShiftTimePart(parts[0]);
  const endPart = parseShiftTimePart(parts[parts.length - 1]);
  if (!startPart || !endPart) return null;

  let startH;
  let endH;
  const startMin = startPart.minute;
  const endMin = endPart.minute;

  if (startPart.explicitAmPm && endPart.explicitAmPm) {
    startH = applyExplicitAmPm(startPart);
    endH = applyExplicitAmPm(endPart);
  } else if (!startPart.explicitAmPm && !endPart.explicitAmPm) {
    // "1-8", "2-8", "6-8" → afternoon/evening (both PM). Car wash does not
    // run 1am–8am shifts; opening is 7am.
    if (
      startPart.hour >= 1 &&
      startPart.hour <= 6 &&
      endPart.hour >= 7 &&
      endPart.hour <= 11 &&
      endPart.hour > startPart.hour
    ) {
      startH = startPart.hour + 12;
      endH = endPart.hour + 12;
    } else {
      startH = startPart.hour === 12 ? 12 : startPart.hour;
      endH = inferBareEndHour(startH, endPart.hour);
    }
  } else if (!endPart.explicitAmPm) {
    // "1pm-8", "7am-8", "10am-6"
    startH = applyExplicitAmPm(startPart);
    endH = inferBareEndHour(startH, endPart.hour);
  } else {
    // "1-8pm", "7-8pm"
    endH = applyExplicitAmPm(endPart);
    startH = startPart.hour === 12 ? 12 : startPart.hour;
    // Prefer PM start when a bare morning hour would make an absurdly long shift.
    if (startH >= 1 && startH <= 6 && endH >= 12 && endH - startH > 12) {
      startH += 12;
    }
  }

  // One more overnight bump for explicit ends that cross midnight (7pm-1am).
  if (endH < startH || (endH === startH && endMin < startMin)) {
    // leave as overnight; consumer uses isOvernight
  }

  const start = { hour: startH, minute: startMin };
  const end = { hour: endH, minute: endMin };
  const isOvernight = end.hour < start.hour || (end.hour === start.hour && end.minute < start.minute);
  return { start, end, isOvernight };
}

export function parseShiftStartTime(shiftStr) {
  const times = parseShiftTimes(shiftStr);
  return times ? times.start : null;
}

export function parseShiftEndTime(shiftStr) {
  const times = parseShiftTimes(shiftStr);
  return times ? times.end : null;
}

export function parseShiftHours(shiftStr) {
  const times = parseShiftTimes(shiftStr);
  if (!times) return 0;
  let start = times.start.hour + times.start.minute / 60;
  let end = times.end.hour + times.end.minute / 60;
  if (times.isOvernight) end += 24;
  return Math.max(0, end - start);
}

function formatClockPart(hour, minute) {
  const h12 = ((hour + 11) % 12) + 1;
  const ampm = hour >= 12 ? 'pm' : 'am';
  if (!minute) return `${h12}${ampm}`;
  return `${h12}:${String(minute).padStart(2, '0')}${ampm}`;
}

/**
 * Normalize a schedule cell to explicit am/pm (e.g. "1-8" → "1pm-8pm").
 * OFF / OC / PTO / "-" / blank are returned in canonical form; unparseable strings
 * are returned trimmed unchanged.
 */
export function formatShiftTimes(shiftStr) {
  if (shiftStr == null) return '-';
  const raw = String(shiftStr).trim();
  if (!raw || raw === '-') return '-';
  const upper = raw.toUpperCase();
  if (upper === 'OFF' || upper === 'OC' || upper === PTO_CELL) return upper;
  const times = parseShiftTimes(raw);
  if (!times) return raw;
  return `${formatClockPart(times.start.hour, times.start.minute)}-${formatClockPart(times.end.hour, times.end.minute)}`;
}

/** Normalize a schedule input on blur; returns the value written back. */
export function normalizeScheduleCellValue(raw) {
  return formatShiftTimes(raw);
}

export function getChicagoIsoString(dateStr, hour, minute = 0, second = 0, millisecond = 0) {
  const pad = (n) => String(n).padStart(2, '0');
  const padMs = (n) => String(n).padStart(3, '0');
  const timePart = `${pad(hour)}:${pad(minute)}:${pad(second)}.${padMs(millisecond)}`;

  let candidate = new Date(`${dateStr}T${timePart}-05:00`);
  const candDay = candidate.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  const candHour = 
    parseInt(
    candidate.toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hour12: false }),
    10,
  ) % 24; // some browsers say 24 at midnight
  if (candDay === dateStr && candHour === hour) {
    return candidate.toISOString();
  }
  candidate = new Date(`${dateStr}T${timePart}-06:00`);
  return candidate.toISOString();
}

/** Closing hour in America/Chicago for the given YYYY-MM-DD calendar day. */
export function getStoreCloseHour(dateStr) {
  const dow = new Date(`${dateStr}T12:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'short',
    timeZone: 'America/Chicago',
  });
  return dow === 'Sun' ? STORE_CLOSE_HOUR_SUNDAY : STORE_CLOSE_HOUR_WEEKDAY;
}

/**
 * Match a schedule header to a calendar day in America/Chicago.
 * Prefer M/D date match (safe across weeks). Weekday-only matching is only
 * allowed when the schedule has no dated headers — otherwise "Fri" on next
 * week's grid would steal this Friday's shift and auto-sweep at the wrong time.
 */
export function findScheduleDayIndex(headers, logDate, timeZone = 'America/Chicago') {
  if (!headers?.length || !logDate) return -1;
  const mo = parseInt(logDate.toLocaleDateString('en-US', { timeZone, month: 'numeric' }), 10);
  const dy = parseInt(logDate.toLocaleDateString('en-US', { timeZone, day: 'numeric' }), 10);
  const dayAbbr = logDate
    .toLocaleDateString('en-US', { timeZone, weekday: 'short' })
    .toUpperCase();

  const list = headers.map((h) => (h == null ? '' : h.toString()));
  const datedIdx = list.findIndex((hStr) => {
    const m = hStr.match(/(\d{1,2})\/(\d{1,2})/);
    return !!(m && parseInt(m[1], 10) === mo && parseInt(m[2], 10) === dy);
  });
  if (datedIdx >= 0) return datedIdx;

  const anyDated = list.some((hStr) => /\d{1,2}\/\d{1,2}/.test(hStr));
  if (anyDated) return -1;

  return list.findIndex((hStr) => hStr.toUpperCase().startsWith(dayAbbr));
}

/**
 * Resolve an employee's shift string for the day of `logDate` from recent
 * schedule rows. Schedules are expected newest-first. Once a schedule whose
 * headers cover that calendar day is found and lists the employee, that cell
 * wins — even when OFF/blank — so we never fall through to another week's Fri.
 */
export function findShiftForUser(schedules, employeeName, logDate, timeZone = 'America/Chicago') {
  if (!schedules?.length || !employeeName || !logDate) return null;
  const targetName = employeeName.trim().toLowerCase();
  if (!targetName) return null;

  for (const sched of schedules) {
    try {
      const parsed = typeof sched.content === 'string' ? JSON.parse(sched.content) : sched.content;
      if (!parsed) continue;
      const dayIdx = findScheduleDayIndex(parsed.headers || [], logDate, timeZone);
      if (dayIdx < 0) continue;

      const myRow = (parsed.rows || []).find(
        (r) => r.employee?.trim().toLowerCase() === targetName,
      );
      if (!myRow) continue;

      return myRow.shifts?.[dayIdx] || null;
    } catch {
      // ignore bad schedule JSON
    }
  }
  return null;
}

function storeCloseAutoOutIso(logDate) {
  const TZ = 'America/Chicago';
  const logDay = logDate.toLocaleDateString('en-CA', { timeZone: TZ });
  const inHour = 
    parseInt(
    logDate.toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', hour12: false }),
    10,
  ) % 24; // some browsers say 24 at midnight
  const inMin = parseInt(
    logDate.toLocaleTimeString('en-US', { timeZone: TZ, minute: 'numeric' }),
    10,
  );
  const closeHour = getStoreCloseHour(logDay);
  let targetDay = logDay;
  let outHour;
  let outMin;

  if (inHour < closeHour) {
    // No schedule (or unparseable / already-ended cell): close at store hours.
    // Do NOT use clock-in+8 — a 6am open punch would land at 2pm.
    outHour = closeHour;
    outMin = 0;
  } else {
    outHour = (inHour + 8) % 24;
    outMin = inMin;
    if (inHour + 8 >= 24) {
      const d = new Date(`${logDay}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() + 1);
      targetDay = d.toISOString().split('T')[0];
    }
  }

  return getChicagoIsoString(targetDay, outHour, outMin, 0, 0);
}

export function getAutoOutIso(logDate, shiftStr) {
  const TZ = 'America/Chicago';
  const logDay = logDate.toLocaleDateString('en-CA', { timeZone: TZ });
  const inMs = logDate.getTime();

  if (shiftStr) {
    const shiftTimes = parseShiftTimes(shiftStr);
    if (shiftTimes) {
      let targetDay = logDay;
      if (shiftTimes.isOvernight) {
        const d = new Date(`${logDay}T12:00:00Z`);
        d.setUTCDate(d.getUTCDate() + 1);
        targetDay = d.toISOString().split('T')[0];
      }
      const scheduledIso = getChicagoIsoString(
        targetDay,
        shiftTimes.end.hour,
        shiftTimes.end.minute,
        0,
        0,
      );
      // Never stamp an OUT before the open IN (e.g. afternoon cover on a
      // morning-only cell like 7-2, or a late re-clock after scheduled end).
      if (new Date(scheduledIso).getTime() > inMs) {
        return scheduledIso;
      }
      return storeCloseAutoOutIso(logDate);
    }
  }

  return storeCloseAutoOutIso(logDate);
}

export function hasForgottenClockOut(logDate, shiftStr, now = new Date()) {
  const elapsedMs = now.getTime() - logDate.getTime();
  const elapsedHours = elapsedMs / (1000 * 60 * 60);

  if (elapsedHours < 2) return false;

  const autoOutIso = getAutoOutIso(logDate, shiftStr);
  const autoOutTime = new Date(autoOutIso).getTime();
  const GRACE_MS = 2 * 60 * 60 * 1000;
  const scheduled = shiftStr ? parseShiftTimes(shiftStr) : null;

  if (now.getTime() >= autoOutTime + GRACE_MS) {
    return true;
  }

  // 14h hard cap only when there is no parseable scheduled end — otherwise a
  // 6am IN on a 7-8 shift would sweep at exactly 8pm and skip the 2h grace.
  if (!scheduled && elapsedHours >= 14) return true;

  return false;
}

/**
 * Guard before inserting a backdated System Auto-Sweep OUT.
 * Rejects stamps at/before the open IN, and rejects inserts that would land
 * BEFORE an already-recorded later punch (e.g. OUT at 8am when they already
 * clocked IN at 11am for today's shift — that only spams Telegram).
 */
export function isSafeAutoSweepOutInsert(openInCreatedAt, autoOutIso, laterPunches = []) {
  const inMs = new Date(openInCreatedAt).getTime();
  const outMs = new Date(autoOutIso).getTime();
  if (!Number.isFinite(inMs) || !Number.isFinite(outMs)) return false;
  if (outMs <= inMs) return false;
  for (const punch of laterPunches || []) {
    const t = new Date(punch.created_at).getTime();
    if (!Number.isFinite(t)) continue;
    if (t > inMs && t > outMs) return false;
  }
  return true;
}

/**
 * Pick the open IN that a deleted System Auto-Sweep OUT closed: latest IN-like
 * punch at or before the OUT. Avoids attaching AUTO_SWEEP_CLEARED to a newer
 * next-day IN inside a ±20h window.
 */
export function pickOpenInCreatedAtForSweepOut(inLogs, deletedOutCreatedAt) {
  const outMs = new Date(deletedOutCreatedAt).getTime();
  if (!Number.isFinite(outMs)) return null;
  let best = null;
  let bestMs = -Infinity;
  for (const log of inLogs || []) {
    const t = new Date(log.created_at).getTime();
    if (!Number.isFinite(t) || t > outMs) continue;
    if (t >= bestMs) {
      bestMs = t;
      best = log.created_at;
    }
  }
  return best;
}

/** Payroll records (punches) are kept this long. */
export const PUNCH_RETENTION_YEARS = 2;

/**
 * Punches before this moment may be deleted. Uses the earlier of this device's
 * clock and the newest punch on record, so a device with its date set wrong
 * can't delete records early. Null when there are no punches to go by.
 */
export function punchPurgeCutoff(newestPunchAt, now = Date.now()) {
  const newest = new Date(newestPunchAt ?? NaN).getTime();
  if (!Number.isFinite(newest)) return null;
  const cutoff = new Date(Math.min(newest, now));
  cutoff.setFullYear(cutoff.getFullYear() - PUNCH_RETENTION_YEARS);
  return cutoff;
}

/** Supervisors can view schedules but not post, edit, publish or delete them. */
export function canEditSchedules() {
  return state.managerLoggedIn && state.currentManagerRole !== 'Supervisor';
}

// --- Paged fetch ---
// Supabase returns at most 1000 rows per request. Queries that read every punch
// (timesheets, payroll export) sort oldest-first, so past that cap the NEWEST
// punches were silently dropped. This reads page by page until a short page.
// `buildQuery` must return a fresh, fully ordered query each call.
export async function fetchAllRows(buildQuery, pageSize = 1000) {
  const rows = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await buildQuery().range(from, from + pageSize - 1);
    if (error) return { data: null, error };
    rows.push(...(data || []));
    if (!data || data.length < pageSize) return { data: rows, error: null };
  }
}

// --- CSV Download Helper ---
/**
 * Inside the Longhorn iPhone/Android app the page runs in a web view that
 * can't save downloads or print, so the app sets window.LCW_NATIVE and does
 * those natively (share sheet / print dialog). Older app builds don't set it.
 */
export function nativeApp() {
  return window.ReactNativeWebView && window.LCW_NATIVE ? window.LCW_NATIVE : null;
}

/** Hands a text file to the app's share sheet. Returns false outside the app. */
export function saveFileInApp(content, filename, mimeType) {
  const app = nativeApp();
  if (!app || !app.saveFile) return false;
  window.ReactNativeWebView.postMessage(
    JSON.stringify({ type: 'save_file', filename, mimeType, content: String(content) }),
  );
  return true;
}

/**
 * Prints the current page: window.print() in a browser; in the app, a script-free
 * copy of the page goes to the native print dialog (print CSS still applies).
 */
export function printPage() {
  const app = nativeApp();
  if (!app || !app.print) {
    window.print();
    return;
  }
  const doc = document.documentElement.cloneNode(true);
  doc.querySelectorAll('script, iframe, noscript').forEach((el) => el.remove());
  const head = doc.querySelector('head');
  if (head) {
    const base = document.createElement('base');
    base.href = location.href;
    head.insertBefore(base, head.firstChild);
  }
  window.ReactNativeWebView.postMessage(
    JSON.stringify({ type: 'print', html: '<!DOCTYPE html>' + doc.outerHTML }),
  );
}

export function downloadCsv(csvContent, filename) {
  if (saveFileInApp(csvContent, filename, 'text/csv')) return;
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  link.setAttribute('href', url);
  link.setAttribute('download', filename);
  link.style.visibility = 'hidden';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

// --- Save Setting (upsert) ---
export async function saveSettingRobust(key, value) {
  const db = window.supabaseClient;
  const { data, error: updateErr } = await db
    .from('settings')
    .update({ value })
    .eq('id', key)
    .select();
  if (!updateErr && data && data.length > 0) return true;
  await db.from('settings').delete().eq('id', key);
  const { error: insertErr } = await db.from('settings').insert({ id: key, value });
  if (insertErr) throw insertErr;
  return true;
}
