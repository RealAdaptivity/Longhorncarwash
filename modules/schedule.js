import {
  state,
  showToast,
  parseShiftHours,
  confirmAppDialog,
  normalizeScheduleCellValue,
  isPtoCell,
  collectSchedulePtoDays,
  closestYearDate,
  findTimeOffConflicts,
  escHtml,
  canEditSchedules,
  getPtoPeriod,
  getPtoSummary,
  toDateKey,
  saveFileInApp,
  printPage,
} from './utils.js';
import {
  buildScheduleDays,
  chicagoToday,
  daysHtml,
  formatWeekTitle,
  pickDefaultWeek,
  printTableHtml,
} from './schedule-view.js';
import { callServer, fetchDirectory } from './session.js';

function updateCellStyles(input) {
  const val = input.value.trim().toUpperCase();
  const kind =
    !val || val === '-' || val === 'OFF' ? 'off' : val === 'OC' || val === 'PTO' ? val.toLowerCase() : 'on';
  input.classList.remove('is-off', 'is-oc', 'is-pto', 'is-on');
  input.classList.add(`is-${kind}`);
}

function recalculateRowTotal(tr) {
  let rowTotal = 0;
  tr.querySelectorAll('.sched-cell').forEach((inp) => {
    rowTotal += parseShiftHours(inp.value);
  });
  const totalCell = tr.cells[tr.cells.length - 1];
  if (totalCell) {
    totalCell.textContent = rowTotal.toFixed(1);
    totalCell.classList.toggle('is-overtime', rowTotal > 40);
  }
}

// Keep only the first row per employee name. Guards against schedules or
// templates that were saved while the editor showed duplicate rows.
function dedupeRows(rows) {
  const seen = new Set();
  return (rows || []).filter((r) => {
    const key = (r?.employee || '').trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Each editor load takes a ticket. A load only draws rows if no newer load
// started while it was waiting on the network, so overlapping loads (e.g. a
// double-tap on Auto-Fill or Edit) can't each append a full list.
let editorLoadTicket = 0;
function startEditorLoad() {
  editorLoadTicket += 1;
  return editorLoadTicket;
}
function isCurrentEditorLoad(ticket) {
  return ticket === editorLoadTicket;
}

// Replace the editor's rows. `rows` is [{ employee, shifts }].
function renderEditorRows(tbody, rows) {
  if (!tbody) return;
  tbody.innerHTML = '';
  dedupeRows(rows).forEach((r) => {
    const shifts = r.shifts && r.shifts.length ? r.shifts : Array(7).fill('');
    let rowTotal = 0;
    const cellsHtml = shifts
      .map((s) => {
        rowTotal += parseShiftHours(s);
        return `<td><input type="text" class="input-field sched-cell" value="${escHtml(s)}" placeholder="7am-8pm"></td>`;
      })
      .join('');
    const tr = document.createElement('tr');
    tr.innerHTML = `<td><strong>${escHtml(r.employee)}</strong></td>${cellsHtml}<td class="sched-row-total${rowTotal > 40 ? ' is-overtime' : ''}">${rowTotal.toFixed(1)}</td>`;
    tbody.appendChild(tr);
    bindEditorRowEvents(tr);
  });
}

// --- PTO on the schedule ---
// Look up user ids by (lower-cased) schedule name.
async function fetchNameToUser() {
  const nameToId = {};
  (await fetchDirectory()).forEach((u) => {
    if (u.name) nameToId[u.name.trim().toLowerCase()] = u.id;
  });
  return nameToId;
}

/**
 * Before saving: list employees this schedule would push past the PTO they
 * have in a PTO year (earned from their start date, plus manager adjustments).
 * Counts PTO already recorded for other dates plus the PTO cells here.
 */
async function findPtoOverages(scheduleData) {
  const nameToId = await fetchNameToUser();
  const { coveredDates, days } = collectSchedulePtoDays(scheduleData, nameToId);
  if (!days.length) return [];
  const userIds = [...new Set(days.map((d) => d.user_id))];
  const since = new Date(Date.now() - 400 * 86400000);
  const [usersRes, recordedRes, adjRes] = await Promise.all([
    window.supabaseClient.from('users').select('id, name, hire_date').in('id', userIds),
    window.supabaseClient
      .from('pto_days')
      .select('user_id, pto_date, schedule_id')
      .in('user_id', userIds)
      .gte('pto_date', toDateKey(since)),
    window.supabaseClient
      .from('pto_adjustments')
      .select('user_id, days, created_at')
      .in('user_id', userIds)
      .gte('created_at', since.toISOString()),
  ]);
  if (usersRes.error || recordedRes.error || adjRes.error) return []; // PTO not set up yet
  const covered = new Set(coveredDates);
  const overages = [];
  (usersRes.data || []).forEach((u) => {
    const mine = days.filter((d) => d.user_id === u.id).map((d) => d.pto_date);
    // Saving replaces only schedule-made PTO on the dates this schedule covers;
    // requested and manager-added days stay, so they still count.
    const ptoDates = [
      ...new Set([
        ...(recordedRes.data || [])
          .filter((r) => r.user_id === u.id && !(covered.has(r.pto_date) && r.schedule_id))
          .map((r) => r.pto_date),
        ...mine,
      ]),
    ];
    const adjustments = (adjRes.data || []).filter((a) => a.user_id === u.id);
    // Check each PTO year this schedule touches, as of its last PTO day in it
    // (so PTO earned by then — e.g. at 90 days — counts).
    const checked = new Set();
    [...mine]
      .sort()
      .reverse()
      .forEach((d) => {
        const asOf = new Date(`${d}T12:00:00`);
        const periodKey = toDateKey(getPtoPeriod(u.hire_date, asOf).start);
        if (checked.has(periodKey)) return;
        checked.add(periodKey);
        const summary = getPtoSummary({ hireDate: u.hire_date, ptoDates, adjustments, asOf });
        if (summary.left < 0) {
          overages.push(
            `${u.name} (${summary.used} used, ${summary.earned + summary.adjusted} available)`,
          );
        }
      });
  });
  return overages;
}

/**
 * After saving: make pto_days match this schedule for the dates it covers.
 * Returns how many PTO cells couldn't be placed on a date (no dated headers).
 */
async function syncSchedulePtoDays(scheduleId, scheduleData) {
  const nameToId = await fetchNameToUser();
  const { coveredDates, userIds, days } = collectSchedulePtoDays(scheduleData, nameToId);
  const ptoCells = (scheduleData.rows || []).reduce(
    (n, r) => n + (r.shifts || []).filter(isPtoCell).length,
    0,
  );
  if (coveredDates.length && userIds.length) {
    const { error } = await window.supabaseClient
      .from('pto_days')
      .delete()
      .in('user_id', userIds)
      .in('pto_date', coveredDates)
      // Only schedule-made PTO is the schedule's to remove: days from approved
      // requests or added by a manager in Edit Employee stay.
      .not('schedule_id', 'is', null)
      .is('time_off_request_id', null);
    if (error) throw error;
  }
  if (days.length) {
    const { error } = await window.supabaseClient.from('pto_days').upsert(
      days.map((d) => ({ ...d, schedule_id: scheduleId })),
      { onConflict: 'user_id,pto_date' },
    );
    if (error) throw error;
  }
  return ptoCells - days.length;
}

// Build editor rows for every approved employee, filling shifts from
// `savedRows` where a matching name exists; others get `blank` in each day.
function rowsForUsers(users, savedRows, blank = '-') {
  const saved = dedupeRows(savedRows);
  return (users || []).map((u) => {
    const match = saved.find((r) => r.employee === u.name);
    return { employee: u.name, shifts: match ? match.shifts : Array(7).fill(blank) };
  });
}

function bindEditorRowEvents(tr) {
  tr.querySelectorAll('.sched-cell').forEach((input) => {
    if (!input.placeholder) input.placeholder = '7am-8pm';
    updateCellStyles(input);
    input.addEventListener('input', () => {
      updateCellStyles(input);
      recalculateRowTotal(tr);
    });
    input.addEventListener('blur', () => {
      const next = normalizeScheduleCellValue(input.value);
      if (next !== input.value) input.value = next;
      updateCellStyles(input);
      recalculateRowTotal(tr);
    });
  });
}

// The weeks last loaded, oldest first, and the one the person chose to look at
// (null = open on the current week).
let weeks = [];
let chosenWeekId = null;
let people = {};
let columnsWatcher = null;

const ROLE_LABELS = {
  'site manager': 'Site Manager',
  'assistant site manager': 'Asst. Site Manager',
  'asst. site manager': 'Asst. Site Manager',
  supervisor: 'Supervisor',
  employee: '',
};

const chicagoTime = (iso, opts) =>
  new Date(iso).toLocaleString('en-US', {
    timeZone: 'America/Chicago',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    ...opts,
  });

function toWeek(sched) {
  let content = null;
  try {
    const parsed = JSON.parse(sched.content);
    if (Array.isArray(parsed?.headers) && Array.isArray(parsed?.rows)) content = parsed;
  } catch (e) {
    console.error('Failed to read schedule:', e);
  }
  const refDate = new Date(sched.created_at);
  // No year in the week range, so use the one closest to when it was made (a
  // January week posted in December is next year's).
  const m = String(content?.weekRange || '').match(/(\d+)\/(\d+)/);
  const start = (m && closestYearDate(Number(m[1]), Number(m[2]), refDate)) || refDate;
  return { id: String(sched.id), sched, content, refDate, start, isDraft: sched.status === 'pending' };
}

function selectedWeek() {
  return weeks.find((w) => w.id === chosenWeekId) || pickDefaultWeek(weeks);
}

// On a phone the columns scroll sideways: start on today. Waits for the
// columns to have a size, since the page may be drawn before it's shown.
function startOnToday(container) {
  columnsWatcher?.disconnect();
  columnsWatcher = null;
  const days = container.querySelector('.sc-days');
  const today = days?.querySelector('.sc-day--today');
  if (!today || typeof ResizeObserver === 'undefined') return;
  columnsWatcher = new ResizeObserver(() => {
    if (!days.clientWidth) return;
    days.scrollLeft = today.offsetLeft - (days.clientWidth - today.offsetWidth) / 2;
    columnsWatcher?.disconnect();
    columnsWatcher = null;
  });
  columnsWatcher.observe(days);
}

function weekStatusHtml(week) {
  const { sched, isDraft } = week;
  const status = isDraft
    ? `<span class="sc-draft">Draft, not live</span> Made ${chicagoTime(sched.created_at)}${
        sched.publish_at ? `. Goes live by itself ${chicagoTime(sched.publish_at)}` : ''
      }`
    : `Posted ${chicagoTime(sched.created_at, { weekday: 'short' })}`;
  const canEdit = canEditSchedules();
  const edit = canEdit
    ? `${isDraft ? `<button type="button" class="sc-btn sc-btn--solid btn-publish-schedule" data-id="${escHtml(sched.id)}">Publish</button>` : ''}
        <button type="button" class="sc-btn btn-edit-schedule" data-id="${escHtml(sched.id)}" data-status="${escHtml(sched.status || 'published')}" data-publish-at="${escHtml(sched.publish_at || '')}" data-content="${encodeURIComponent(sched.content)}">Edit week</button>
        <button type="button" class="sc-btn sc-btn--danger btn-delete-schedule" data-id="${escHtml(sched.id)}">Delete</button>`
    : '';
  // The print button here is for phones, where the one in the header is hidden.
  return `<div class="sc-status"><p>${status}</p><div class="sc-actions${canEdit ? ' sc-actions--edit' : ''}">${edit}<button type="button" class="sc-btn btn-print-week">Print</button></div></div>`;
}

function renderWeek() {
  const list = document.getElementById('schedule-list');
  const title = document.getElementById('schedule-week-title');
  const select = document.getElementById('schedule-week-select');
  if (!list) return;

  const week = selectedWeek();
  const index = weeks.indexOf(week);
  const weekName = (w) => formatWeekTitle(w.content?.weekRange);
  if (title) title.textContent = week ? weekName(week) : 'Schedule';
  if (select) {
    select.innerHTML = weeks
      .map((w) => `<option value="${escHtml(w.id)}">${escHtml(weekName(w))}${w.isDraft ? ' (Draft)' : ''}</option>`)
      .join('');
    select.disabled = weeks.length < 2;
    if (week) select.value = week.id;
  }
  const prev = document.getElementById('btn-schedule-prev');
  const next = document.getElementById('btn-schedule-next');
  if (prev) prev.disabled = index <= 0;
  if (next) next.disabled = index < 0 || index >= weeks.length - 1;

  if (!week) {
    list.innerHTML = '<p class="sc-message">No schedules posted yet.</p>';
    return;
  }
  const me = (state.currentPortalEmployee || state.currentUser)?.name || '';
  const body = week.content
    ? daysHtml(buildScheduleDays(week.content, { refDate: week.refDate }), {
        people,
        me,
        weekRange: week.content.weekRange || '',
      }) + printTableHtml(week.content)
    : `<p class="sc-message sc-message--text">${escHtml(week.sched.content)}</p>`;
  list.innerHTML = `${weekStatusHtml(week)}${body}`;
  startOnToday(list);
}

function stepWeek(by) {
  const target = weeks[weeks.indexOf(selectedWeek()) + by];
  if (!target) return;
  chosenWeekId = target.id;
  renderWeek();
}

/** Load every schedule and draw one. `showId` opens a particular one (after saving it). */
export async function loadSchedules(showId) {
  const scheduleList = document.getElementById('schedule-list');
  if (!scheduleList) return;
  if (showId) chosenWeekId = String(showId);

  try {
    const [schedulesRes, directory] = await Promise.all([
      window.supabaseClient.from('schedules').select('*'),
      fetchDirectory(),
    ]);
    if (schedulesRes.error) throw schedulesRes.error;

    people = {};
    directory.forEach((u) => {
      const role = (u.role || '').trim();
      people[(u.name || '').trim().toLowerCase()] = {
        role: ROLE_LABELS[role.toLowerCase()] ?? role,
        isClockedIn: u.is_clocked_in,
        avatar: u.avatar || null,
      };
    });

    // Pending schedules are drafts: only visible to a logged-in manager so they
    // can review and edit before publishing. Everyone else sees live schedules.
    weeks = (schedulesRes.data || [])
      .filter((s) => state.managerLoggedIn || s.status !== 'pending')
      .map(toWeek)
      .sort((a, b) => a.start - b.start);
    renderWeek();
  } catch (e) {
    console.error('Failed to load schedules:', e);
    scheduleList.innerHTML = '<p class="sc-message sc-message--error">Failed to load schedules.</p>';
  }
}

// --- Calendar Export ---
window.downloadCalendar = function downloadCalendar(encodedData) {
  try {
    const data = JSON.parse(decodeURIComponent(encodedData));
    const { employee, shifts, weekRange } = data;
    const year = new Date().getFullYear();
    let baseDate = new Date();

    try {
      const parts = weekRange.split('-').map((p) => p.trim());
      const startPart = parts[0];
      if (startPart.includes('/')) {
        const [m, d] = startPart.split('/').map(Number);
        if (!isNaN(m) && !isNaN(d)) baseDate = new Date(year, m - 1, d);
      } else {
        const p = new Date(`${startPart}, ${year}`);
        if (!isNaN(p.getTime())) baseDate = p;
      }
    } catch (e) {
      console.error('Failed to parse week range for calendar:', e);
    }

    let icsContent = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Longhorn Car Wash//Timeclock//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
    ];

    shifts.forEach((s, idx) => {
      if (!s || s === '-' || s.toLowerCase() === 'off' || s.toLowerCase() === 'oc') return;
      const hours = s.split('-');
      if (hours.length < 2) return;

      function parseTime(ts) {
        let [h, m] = ts.split(':').map(Number);
        if (isNaN(m)) m = 0;
        return { h, m };
      }

      const start = parseTime(hours[0].trim());
      const end = parseTime(hours[1].trim());
      let sh = start.h,
        eh = end.h;
      if (sh >= 1 && sh < 7) sh += 12;
      if (eh <= sh && eh !== 0) eh += 12;

      const formatDate = (offset, h, m) => {
        const d = new Date(baseDate);
        d.setDate(baseDate.getDate() + offset);
        d.setHours(h, m, 0);
        const pad = (n) => String(n).padStart(2, '0');
        return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00Z`;
      };

      const dtStamp = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
      const uid = `shift-${employee.replace(/\s+/g, '-')}-${idx}-${Date.now()}@longhorn.com`;
      icsContent.push(
        'BEGIN:VEVENT',
        `UID:${uid}`,
        `DTSTAMP:${dtStamp}`,
        `SUMMARY:Car Wash Shift: ${employee}`,
        `DTSTART:${formatDate(idx, sh, start.m)}`,
        `DTEND:${formatDate(idx, eh, end.m)}`,
        'LOCATION:Longhorn Car Wash',
        'END:VEVENT',
      );
    });

    icsContent.push('END:VCALENDAR');
    const content = icsContent.join('\r\n');
    const fileName = `${employee}_Schedule.ics`;
    const isIOS =
      /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

    if (saveFileInApp(content, fileName, 'text/calendar')) {
      // In the app: share sheet (opens in Calendar, Files, Mail…).
    } else if (isIOS) {
      window.location.href = `data:text/calendar;base64,${btoa(unescape(encodeURIComponent(content)))}`;
    } else {
      const blob = new Blob([content], { type: 'text/calendar;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', fileName);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    }
    showToast('Calendar file generated!');
  } catch (err) {
    console.error(err);
    showToast('Failed to generate calendar file.', 'error');
  }
};

export function init() {
  const scheduleList = document.getElementById('schedule-list');
  const btnShowPostSchedule = document.getElementById('btn-show-post-schedule');
  const postScheduleSection = document.getElementById('post-schedule-section');
  const scheduleWeekRange = document.getElementById('schedule-week-range');
  const scheduleEditorBody = document.getElementById('schedule-editor-body');
  const btnSubmitSchedule = document.getElementById('btn-submit-schedule');
  const scheduleHeaderInputs = document.querySelectorAll('.schedule-header-input');
  const btnPrintSchedule = document.getElementById('btn-print-schedule');
  const btnScheduleManagerLogin = document.getElementById('btn-schedule-manager-login');
  const scheduleManagerAuth = document.getElementById('schedule-manager-auth');
  const schedulePublishAt = document.getElementById('schedule-publish-at');
  const scheduleAutopublishRow = document.getElementById('schedule-autopublish-row');

  // Convert a stored UTC ISO timestamp into the local `YYYY-MM-DDTHH:mm` value a
  // datetime-local input expects (and back-conversion happens via `new Date()`).
  function isoToLocalInput(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  if (btnPrintSchedule) btnPrintSchedule.addEventListener('click', () => printPage());

  document.getElementById('btn-schedule-prev')?.addEventListener('click', () => stepWeek(-1));
  document.getElementById('btn-schedule-next')?.addEventListener('click', () => stepWeek(1));
  document.getElementById('schedule-week-select')?.addEventListener('change', (e) => {
    chosenWeekId = e.target.value;
    renderWeek();
  });

  const editorTitle = document.getElementById('schedule-editor-title');
  function closeEditor() {
    state.editingScheduleId = null;
    state.editingScheduleStatus = null;
    state.editingScheduleOriginalContent = null;
    if (postScheduleSection) postScheduleSection.classList.add('hidden');
  }
  document.getElementById('btn-cancel-schedule')?.addEventListener('click', closeEditor);

  if (btnScheduleManagerLogin) {
    btnScheduleManagerLogin.addEventListener('click', () => {
      if (scheduleManagerAuth) scheduleManagerAuth.classList.toggle('hidden');
    });
  }

  if (btnShowPostSchedule) {
    btnShowPostSchedule.addEventListener('click', async () => {
      state.editingScheduleId = null;
      state.editingScheduleStatus = null;
      state.editingScheduleOriginalContent = null;
      if (btnSubmitSchedule) btnSubmitSchedule.textContent = 'Save Draft';
      if (editorTitle) editorTitle.textContent = 'New week';
      if (scheduleWeekRange) scheduleWeekRange.value = '';
      if (schedulePublishAt) schedulePublishAt.value = '';
      if (scheduleAutopublishRow) scheduleAutopublishRow.classList.remove('hidden');
      if (postScheduleSection) postScheduleSection.classList.toggle('hidden');

      if (postScheduleSection && !postScheduleSection.classList.contains('hidden')) {
        const ticket = startEditorLoad();
        try {
          const users = await fetchDirectory();
          if (!isCurrentEditorLoad(ticket)) return;
          renderEditorRows(scheduleEditorBody, rowsForUsers(users, [], ''));
          scheduleHeaderInputs.forEach((inp, idx) => {
            inp.value = ['Wed', 'Thu', 'Fri', 'Sat', 'Sun', 'Mon', 'Tue'][idx];
          });
        } catch (e) {
          showToast('Failed to load employees for schedule editor.', 'error');
        }
      }
    });
  }

  if (scheduleWeekRange) {
    scheduleWeekRange.addEventListener('input', () => {
      const val = scheduleWeekRange.value.trim();
      if (!val) return;
      try {
        const match = val.match(/(\d+)\/(\d+)/);
        if (!match) return;
        const startDate = new Date(
          new Date().getFullYear(),
          parseInt(match[1]) - 1,
          parseInt(match[2]),
        );
        if (isNaN(startDate.getTime())) return;
        scheduleHeaderInputs.forEach((inp, idx) => {
          const d = new Date(startDate);
          d.setDate(startDate.getDate() + idx);
          inp.value = `${['Wed', 'Thu', 'Fri', 'Sat', 'Sun', 'Mon', 'Tue'][idx]} ${d.getMonth() + 1}/${d.getDate()}`;
        });
      } catch (e) {
        console.error('Failed to auto-fill schedule date headers:', e);
      }
    });
  }

  // Read the current state of the schedule editor into a plain object. Used
  // both to build what gets saved and to snapshot the editor when editing
  // begins, so an unchanged save can be detected reliably.
  function readScheduleEditor() {
    const weekRange = scheduleWeekRange
      ? scheduleWeekRange.value.trim() || 'Weekly Schedule'
      : 'Weekly Schedule';
    const headers = Array.from(document.querySelectorAll('.schedule-header-input')).map(
      (i) => i.value || '-',
    );
    const rows = [];
    scheduleEditorBody?.querySelectorAll('tr').forEach((tr) => {
      const employee = tr.querySelector('td strong')?.innerText || '';
      const shifts = Array.from(tr.querySelectorAll('.sched-cell')).map((i) =>
        normalizeScheduleCellValue(i.value || '-'),
      );
      rows.push({ employee, shifts });
    });
    return { weekRange, headers, rows: dedupeRows(rows) };
  }

  if (btnSubmitSchedule) {
    btnSubmitSchedule.addEventListener('click', async () => {
      if (!canEditSchedules()) {
        showToast("Your role can view schedules but can't change them.", 'error');
        return;
      }
      btnSubmitSchedule.disabled = true;
      btnSubmitSchedule.style.opacity = '0.5';

      const scheduleData = readScheduleEditor();
      const { weekRange, rows } = scheduleData;

      // Conflict detection
      try {
        const { data: timeoffs } = await window.supabaseClient
          .from('time_off_requests')
          .select('*')
          .eq('status', 'Approved');
        if (timeoffs) {
          const conflicts = findTimeOffConflicts(
            scheduleData,
            timeoffs,
            await fetchNameToUser(),
          );

          if (conflicts.length > 0) {
            const ok = await confirmAppDialog({
              title: 'Time-Off Conflict',
              message: `Warning: These employees are scheduled on days they have approved time off: ${conflicts.join(', ')}. Proceed?`,
              confirmLabel: 'Proceed',
              tone: 'primary',
            });
            if (!ok) {
              btnSubmitSchedule.disabled = false;
              btnSubmitSchedule.style.opacity = '1';
              return;
            }
          }
        }
      } catch (e) {
        console.error('Conflict detection error', e);
      }

      // PTO allowance check — warn before anyone goes over their yearly days.
      try {
        const overages = await findPtoOverages(scheduleData);
        if (overages.length > 0) {
          const ok = await confirmAppDialog({
            title: 'Not Enough PTO',
            message: `This schedule uses more PTO than these employees have left: ${overages.join(', ')}. Save anyway?`,
            confirmLabel: 'Save Anyway',
            tone: 'primary',
          });
          if (!ok) {
            btnSubmitSchedule.disabled = false;
            btnSubmitSchedule.style.opacity = '1';
            return;
          }
        }
      } catch (e) {
        console.error('PTO check error', e);
      }

      try {
        const newContent = JSON.stringify(scheduleData);

        // When editing, compare against the snapshot taken when the editor was
        // opened. If the manager changed nothing, skip re-notifying everyone.
        // A brand-new post has no snapshot and always counts as changed.
        const contentChanged =
          !state.editingScheduleId ||
          state.editingScheduleOriginalContent == null ||
          newContent !== state.editingScheduleOriginalContent;

        // New schedules are saved as pending drafts so a manager can review and
        // adjust them before they go live. An edit keeps whatever status the
        // schedule already had (a draft stays a draft; a live one stays live).
        const isNew = !state.editingScheduleId;
        const isDraft = isNew || state.editingScheduleStatus === 'pending';

        // Optional auto-publish time only applies to drafts. Stored as UTC.
        const publishAtRaw = schedulePublishAt ? schedulePublishAt.value : '';
        const publishAtIso = isDraft && publishAtRaw ? new Date(publishAtRaw).toISOString() : null;

        let error;
        let savedScheduleId = state.editingScheduleId;
        if (state.editingScheduleId) {
          // Editing a draft can change its auto-publish time; editing a live
          // schedule leaves publish workflow fields untouched.
          const updatePayload = isDraft
            ? { content: newContent, publish_at: publishAtIso }
            : { content: newContent };
          ({ error } = await window.supabaseClient
            .from('schedules')
            .update(updatePayload)
            .eq('id', state.editingScheduleId));
        } else {
          let inserted;
          ({ data: inserted, error } = await window.supabaseClient
            .from('schedules')
            .insert([{ content: newContent, status: 'pending', publish_at: publishAtIso }])
            .select('id'));
          savedScheduleId = inserted && inserted[0] ? inserted[0].id : null;
        }
        if (error) throw error;

        // Record PTO cells as used PTO days. Isolated so a PTO problem never
        // blocks the schedule itself from saving.
        let ptoWarning = '';
        try {
          const unplaced = await syncSchedulePtoDays(savedScheduleId, scheduleData);
          if (unplaced > 0)
            ptoWarning =
              'Schedule saved, but PTO was not counted: add dates to the day headers (e.g. "Wed 1/6").';
        } catch (ptoErr) {
          console.error('PTO sync failed', ptoErr);
          if (scheduleData.rows.some((r) => r.shifts.some(isPtoCell)))
            ptoWarning = 'Schedule saved, but PTO days could not be recorded — try saving again.';
        }

        // Only a live schedule notifies employees, and only when it actually
        // changed. Draft saves stay silent — notifications fire when the draft
        // is published. Isolated so CORS/network failures don't block the save.
        if (!isDraft && contentChanged) {
          try {
            const employeeNames = rows.map((r) => r.employee);
            await callServer('staff_notify_schedule', { p_names: employeeNames, p_week: weekRange });
          } catch (pushErr) {
            console.warn('Failed to send schedule notifications:', pushErr);
          }
        }

        const scheduledNote = publishAtIso
          ? ` It will go live automatically on ${new Date(publishAtIso).toLocaleString('en-US', {
              timeZone: 'America/Chicago',
              month: 'short',
              day: 'numeric',
              hour: 'numeric',
              minute: '2-digit',
            })}.`
          : '';
        if (ptoWarning) showToast(ptoWarning, 'warning');
        else
          showToast(
            isNew
              ? `Draft saved. Review it, then Publish to go live.${scheduledNote}`
              : isDraft
                ? contentChanged
                  ? `Draft updated. Publish when ready.${scheduledNote}`
                  : 'No changes to save.'
                : contentChanged
                  ? 'Schedule updated!'
                  : 'No changes to save.',
          );
        closeEditor();
        loadSchedules(savedScheduleId);
      } catch (err) {
        showToast('Failed to save schedule.', 'error');
      } finally {
        btnSubmitSchedule.disabled = false;
        btnSubmitSchedule.style.opacity = '1';
      }
    });
  }

  // Schedule list delegation (edit, delete, calendar, swap)
  if (scheduleList) {
    scheduleList.addEventListener('click', async (e) => {
      if (
        e.target.matches('.btn-edit-schedule, .btn-publish-schedule, .btn-delete-schedule') &&
        !canEditSchedules()
      ) {
        showToast("Your role can view schedules but can't change them.", 'error');
        return;
      }
      if (e.target.classList.contains('btn-print-week')) {
        printPage();
      } else if (e.target.classList.contains('btn-edit-schedule')) {
        state.editingScheduleId = e.target.dataset.id;
        state.editingScheduleStatus = e.target.dataset.status || 'published';
        state.editingScheduleOriginalContent = null;
        try {
          const parsed = JSON.parse(decodeURIComponent(e.target.dataset.content));
          if (scheduleWeekRange) scheduleWeekRange.value = parsed.weekRange || '';

          // Auto-publish is a draft-only control: show and prefill it for a
          // pending draft, hide it when editing a schedule that is already live.
          const editingDraft = state.editingScheduleStatus === 'pending';
          if (scheduleAutopublishRow)
            scheduleAutopublishRow.classList.toggle('hidden', !editingDraft);
          if (schedulePublishAt)
            schedulePublishAt.value = editingDraft
              ? isoToLocalInput(e.target.dataset.publishAt)
              : '';
          parsed.headers.forEach((h, idx) => {
            if (scheduleHeaderInputs[idx]) scheduleHeaderInputs[idx].value = h;
          });
          const ticket = startEditorLoad();
          const currentUsers = await fetchDirectory();
          if (!isCurrentEditorLoad(ticket)) return;
          renderEditorRows(scheduleEditorBody, rowsForUsers(currentUsers, parsed.rows));

          // Snapshot the freshly-populated editor; a save that matches this
          // exactly means nothing was changed and no notification is sent.
          state.editingScheduleOriginalContent = JSON.stringify(readScheduleEditor());

          if (btnSubmitSchedule)
            btnSubmitSchedule.textContent =
              state.editingScheduleStatus === 'pending' ? 'Save Draft' : 'Save Changes';
          if (editorTitle)
            editorTitle.textContent = `Editing ${formatWeekTitle(parsed.weekRange)}`;
          if (postScheduleSection) {
            postScheduleSection.classList.remove('hidden');
            postScheduleSection.scrollIntoView({ behavior: 'smooth' });
          }
        } catch (err) {
          showToast('Could not load schedule for editing.', 'error');
        }
      } else if (e.target.classList.contains('btn-publish-schedule')) {
        const id = e.target.dataset.id;
        const ok = await confirmAppDialog({
          title: 'Publish Schedule',
          message:
            'Publish this schedule? It will go live for employees and they will be notified.',
          confirmLabel: 'Publish',
          tone: 'primary',
        });
        if (!ok) return;
        e.target.disabled = true;
        e.target.style.opacity = '0.5';
        try {
          const { error } = await window.supabaseClient
            .from('schedules')
            .update({ status: 'published' })
            .eq('id', id);
          if (error) throw error;

          // Notify the scheduled employees now that the schedule is live.
          // Isolated so CORS/network failures don't block publishing.
          try {
            const { data: sched } = await window.supabaseClient
              .from('schedules')
              .select('content')
              .eq('id', id)
              .limit(1)
              .single();
            const parsed = sched ? JSON.parse(sched.content) : null;
            if (parsed) {
              const employeeNames = (parsed.rows || []).map((r) => r.employee);
              await callServer('staff_notify_schedule', {
                p_names: employeeNames,
                p_week: parsed.weekRange || '',
              });
            }
          } catch (pushErr) {
            console.warn('Failed to send schedule notifications:', pushErr);
          }

          showToast('Schedule published! Employees have been notified.');
          loadSchedules();
        } catch (err) {
          showToast('Failed to publish schedule.', 'error');
          e.target.disabled = false;
          e.target.style.opacity = '1';
        }
      } else if (e.target.classList.contains('btn-delete-schedule')) {
        const ok = await confirmAppDialog({
          title: 'Delete Schedule',
          message: 'Delete this schedule?',
          confirmLabel: 'Delete Schedule',
        });
        if (!ok) return;
        try {
          // PTO this schedule assigned for days still to come no longer applies;
          // PTO already taken stays on the employee's record.
          const { error: ptoErr } = await window.supabaseClient
            .from('pto_days')
            .delete()
            .eq('schedule_id', e.target.dataset.id)
            .is('time_off_request_id', null)
            .gte('pto_date', toDateKey(new Date()));
          if (ptoErr) console.warn('Could not clear upcoming PTO for schedule', ptoErr);
          const { error } = await window.supabaseClient
            .from('schedules')
            .delete()
            .eq('id', e.target.dataset.id);
          if (error) throw error;
          showToast('Schedule deleted');
          loadSchedules();
        } catch (err) {
          showToast('Failed to delete schedule.', 'error');
        }
      } else if (e.target.classList.contains('btn-request-swap')) {
        const emp = e.target.dataset.employee;
        const week = e.target.dataset.week;
        const modalShiftSwap = document.getElementById('modal-shift-swap');
        const swapTargetEmployee = document.getElementById('swap-target-employee');

        if (swapTargetEmployee) {
          try {
            const users = await fetchDirectory();
            swapTargetEmployee.innerHTML = '<option value="">Select a teammate...</option>';
            users.forEach((u) => {
              if (u.name !== emp) {
                const opt = document.createElement('option');
                opt.value = u.name;
                opt.textContent = u.name;
                swapTargetEmployee.appendChild(opt);
              }
            });
          } catch (e) {
            showToast('Failed to load employees for swap.', 'error');
          }
        }

        if (modalShiftSwap) {
          modalShiftSwap.dataset.originator = emp;
          modalShiftSwap.dataset.week = week;
          modalShiftSwap.dataset.date = e.target.dataset.date || '';
          // The button sits on one day's shift, so say which one.
          const swapDetails = document.getElementById('swap-details');
          if (swapDetails) swapDetails.value = `My shift ${e.target.dataset.shift}`;
          modalShiftSwap.classList.remove('hidden');
        }
      }
    });
  }

  // Shift swap modal
  const btnCancelSwap = document.getElementById('btn-cancel-swap');
  const btnSubmitSwap = document.getElementById('btn-submit-swap');
  const modalShiftSwap = document.getElementById('modal-shift-swap');

  if (btnCancelSwap)
    btnCancelSwap.addEventListener('click', () => {
      if (modalShiftSwap) modalShiftSwap.classList.add('hidden');
    });
  if (btnSubmitSwap) {
    btnSubmitSwap.addEventListener('click', async () => {
      const swapTargetSelect = document.getElementById('swap-target-employee');
      const swapDetailsInput = document.getElementById('swap-details');
      const target = swapTargetSelect?.value;
      const details = swapDetailsInput?.value.trim();
      if (!target || !details) {
        showToast('Please select a teammate and provide details.', 'error');
        return;
      }
      try {
        // Resolve the chosen teammate's id so the request records who it's with.
        const targetUser = (await fetchDirectory()).find((u) => u.name === target);

        const { error } = await window.supabaseClient.from('shift_swaps').insert([
          {
            original_user_id: (state.currentPortalEmployee || state.currentUser || state.currentManager)?.id,
            target_user_id: targetUser?.id ?? null,
            shift_date: modalShiftSwap?.dataset.date || chicagoToday(),
            week_range: modalShiftSwap?.dataset.week || null,
            details,
            status: 'Pending',
            created_at: new Date().toISOString(),
          },
        ]);
        if (error) throw error;
        showToast('Swap request sent to manager!');
        if (swapDetailsInput) swapDetailsInput.value = '';
        if (swapTargetSelect) swapTargetSelect.value = '';
        if (modalShiftSwap) modalShiftSwap.classList.add('hidden');
      } catch (e) {
        showToast('Failed to send swap request.', 'error');
      }
    });
  }

  // Schedule templates
  const btnSaveTemplate = document.getElementById('btn-save-schedule-template');
  const btnLoadTemplate = document.getElementById('btn-load-schedule-template');

  if (btnSaveTemplate) {
    btnSaveTemplate.addEventListener('click', async () => {
      const rows = [];
      document.querySelectorAll('#schedule-editor-table tbody tr').forEach((tr) => {
        const empName = tr.querySelector('td strong')?.innerText || tr.cells[0].textContent;
        const shifts = Array.from(tr.querySelectorAll('.sched-cell')).map((i) => i.value);
        rows.push({ employee: empName, shifts });
      });
      try {
        const { saveSettingRobust } = await import('./utils.js');
        await saveSettingRobust('schedule_template_standard', JSON.stringify(rows));
        showToast('Schedule saved as standard template!');
      } catch (e) {
        showToast('Failed to save template.', 'error');
      }
    });
  }

  if (btnLoadTemplate) {
    btnLoadTemplate.addEventListener('click', async () => {
      const ticket = startEditorLoad();
      try {
        const { data, error } = await window.supabaseClient
          .from('settings')
          .select('value')
          .eq('id', 'schedule_template_standard')
          .limit(1);
        if (error || !data || data.length === 0) {
          showToast('No template found.', 'error');
          return;
        }
        if (!isCurrentEditorLoad(ticket)) return;
        const rows = JSON.parse(data[0].value);
        const tbody = document.querySelector('#schedule-editor-table tbody');
        renderEditorRows(
          tbody,
          rows.map((r) => ({
            employee: r.employee,
            shifts: (r.shifts || []).map((x) => x || '-'),
          })),
        );
        showToast('Template loaded!');
      } catch (e) {
        showToast('Failed to load template.', 'error');
      }
    });
  }

  // Auto-Fill Previous Week
  const btnAutofill = document.getElementById('btn-autofill-previous-week');
  if (btnAutofill) {
    btnAutofill.addEventListener('click', async () => {
      const ticket = startEditorLoad();
      try {
        const { data, error } = await window.supabaseClient
          .from('schedules')
          .select('*')
          .neq('status', 'pending')
          .order('created_at', { ascending: false })
          .limit(1);
        if (error || !data || data.length === 0) {
          showToast('No previous schedule found.', 'error');
          return;
        }
        const parsed = JSON.parse(data[0].content);
        const tbody = document.getElementById('schedule-editor-body');
        if (!tbody) return;

        const currentUsers = await fetchDirectory();
        if (!isCurrentEditorLoad(ticket)) return;
        // A PTO day is a one-off: don't copy it into the new week.
        const rows = (parsed.rows || []).map((r) => ({
          ...r,
          shifts: (r.shifts || []).map((sh) => (isPtoCell(sh) ? '-' : sh)),
        }));
        renderEditorRows(tbody, rowsForUsers(currentUsers, rows));
        showToast('Auto-filled from previous week!');
      } catch (e) {
        showToast('Failed to auto-fill schedule.', 'error');
      }
    });
  }
}
