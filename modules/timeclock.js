import {
  state,
  showToast,
  checkLocation,
  calculateTotalHoursForLogs,
  parseShiftStartTime,
  parseShiftTimes,
  getAutoOutIso,
  hasForgottenClockOut,
  findShiftForUser,
  getStartOfWeek,
  getBiweeklyWeeks,
  getChicagoIsoString,
  isSafeAutoSweepOutInsert,
  getPunchTransitionError,
  getMissedPunchRequestError,
  findDoubleTapPunchIds,
  SYSTEM_AUTO_SWEEP_LABEL,
  AUTO_SWEEP_CLEARED_ACTION,
} from './utils.js';
import { callServer, endSession, fetchMe, loginWithPin } from './session.js';
import { fetchSettings } from './settings.js';

// --- Camera (Anti-Buddy Punching) ---
let cameraStarting = false;
// False once stopCamera() runs, so a stream that arrives late (the permission
// prompt was still open) is closed instead of leaving the camera on.
let cameraWanted = false;

export function startCamera() {
  const photoVideo = document.getElementById('photo-video');
  const cameraContainer = document.getElementById('camera-container');
  if (!photoVideo || !state.ANTI_BUDDY_ENABLED) return;
  // navigator.mediaDevices is undefined in insecure contexts (http/file) and
  // some in-app webviews. Reading .getUserMedia off undefined throws
  // synchronously, so guard before touching it — otherwise this bubbles out of
  // the (often non-async) callers below and breaks the punch flow.
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    console.error('Camera unavailable in this environment');
    return;
  }
  cameraWanted = true;
  // Already running or being started: don't open a second stream.
  if (state.cameraStream || cameraStarting) return;
  cameraStarting = true;
  try {
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: 'user' } })
      .then((stream) => {
        cameraStarting = false;
        if (!cameraWanted) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        state.cameraStream = stream;
        photoVideo.srcObject = stream;
        if (cameraContainer) cameraContainer.style.display = 'block';
      })
      .catch((err) => {
        cameraStarting = false;
        console.error('Camera access denied or unavailable', err);
      });
  } catch (err) {
    cameraStarting = false;
    console.error('Camera access denied or unavailable', err);
  }
}

export function stopCamera() {
  cameraWanted = false;
  const cameraContainer = document.getElementById('camera-container');
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach((t) => t.stop());
    state.cameraStream = null;
  }
  if (cameraContainer) cameraContainer.style.display = 'none';
}

// The camera only starts when someone types their PIN, so a remembered login
// (or the second punch after one) had no stream and the punch went in without
// a photo. Start it if needed and wait briefly for a real frame. Resolves
// either way; a missing photo must never block a punch.
function ensureCameraReady(timeoutMs = 2500) {
  const photoVideo = document.getElementById('photo-video');
  if (!state.ANTI_BUDDY_ENABLED || !photoVideo) return Promise.resolve();
  if (!state.cameraStream) startCamera();
  return new Promise((resolve) => {
    const started = Date.now();
    const check = () => {
      // readyState >= 2 means the video has a current frame to draw.
      if ((state.cameraStream && photoVideo.readyState >= 2) || Date.now() - started > timeoutMs) {
        resolve();
      } else {
        setTimeout(check, 100);
      }
    };
    check();
  });
}

function capturePhoto() {
  const photoVideo = document.getElementById('photo-video');
  const photoCanvas = document.getElementById('photo-canvas');
  if (!state.ANTI_BUDDY_ENABLED || !state.cameraStream || !photoVideo || !photoCanvas) return null;
  try {
    const ctx = photoCanvas.getContext('2d');
    if (!ctx) return null;
    photoCanvas.width = 320;
    photoCanvas.height = 240;
    ctx.drawImage(photoVideo, 0, 0, 320, 240);
    return photoCanvas.toDataURL('image/jpeg', 0.5);
  } catch (err) {
    // Never let a capture failure block the punch from being recorded.
    console.error('Photo capture failed', err);
    return null;
  }
}

// --- Clock Display ---
function updateClock() {
  const clockDisplay = document.getElementById('clock-display');
  const dateDisplay = document.getElementById('date-display');
  const now = new Date();
  if (clockDisplay) {
    const parts = new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZone: 'America/Chicago',
    }).formatToParts(now);
    const time = parts
      .filter((p) => p.type !== 'dayPeriod')
      .map((p) => p.value)
      .join('')
      .trim();
    const period = parts.find((p) => p.type === 'dayPeriod')?.value || '';
    if (clockDisplay.dataset.shown !== time + period) {
      clockDisplay.dataset.shown = time + period;
      const ampm = document.createElement('span');
      ampm.className = 'tc-ampm';
      ampm.textContent = period;
      clockDisplay.replaceChildren(document.createTextNode(time), ampm);
    }
  }
  if (dateDisplay)
    dateDisplay.textContent = now.toLocaleDateString('en-US', {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
      timeZone: 'America/Chicago',
    });
}

// --- Idle Timeout ---
export function resetIdleTimeout() {
  if (state.idleTimeout) clearTimeout(state.idleTimeout);
  if (state.currentUser && !state.managerLoggedIn) {
    state.idleTimeout = setTimeout(() => {
      // A remembered login stays signed in until "Sign out", so going idle only
      // needs to turn the camera off (it restarts when they punch).
      if (localStorage.getItem('lcw_web_user')) {
        stopCamera();
        return;
      }
      resetTimeclockState();
      showToast('Session expired due to inactivity', 'warning');
    }, 45000);
  }
}

// --- Last known punch (for when the server can't be reached) ---
function queuedPunches() {
  try {
    return JSON.parse(localStorage.getItem('offlineLogs') || '[]');
  } catch {
    return [];
  }
}

function rememberLastPunch(userId, log) {
  try {
    localStorage.setItem(
      'lcw_last_punch',
      JSON.stringify({ user_id: userId, action: log.action, created_at: log.created_at }),
    );
  } catch {
    /* storage full or blocked — only affects offline buttons */
  }
}

// This person's newest punch known to this device: { action, created_at } | null.
function lastPunchOnDevice(userId) {
  const mine = queuedPunches().filter((l) => l.user_id === userId);
  if (mine.length) return mine[mine.length - 1];
  try {
    const saved = JSON.parse(localStorage.getItem('lcw_last_punch') || 'null');
    // Too old to trust: a forgotten clock-out has been closed out by now.
    const fresh = saved && Date.now() - new Date(saved.created_at).getTime() < 16 * 3600000;
    return fresh && saved.user_id === userId ? saved : null;
  } catch {
    return null;
  }
}

async function updateClockActions() {
  if (!state.currentUser || state.currentUser.is_salary) return;

  const btnClockIn = document.getElementById('btn-clock-in');
  const btnClockOut = document.getElementById('btn-clock-out');
  const btnStartLunch = document.getElementById('btn-start-lunch');
  const btnEndLunch = document.getElementById('btn-end-lunch');
  const grid = document.getElementById('clock-action-grid');

  if (!btnClockIn || !btnClockOut || !btnStartLunch || !btnEndLunch) return;

  // Temporarily hide all while loading status
  btnClockIn.style.display = 'none';
  btnClockOut.style.display = 'none';
  btnStartLunch.style.display = 'none';
  btnEndLunch.style.display = 'none';

  try {
    const PUNCH_ACTIONS = ['IN', 'OUT', 'START_LUNCH', 'END_LUNCH', 'CLOCK_IN', 'CLOCK_OUT'];
    const { data: logs, error } = await window.supabaseClient
      .from('time_logs')
      .select('action, created_at')
      .eq('user_id', state.currentUser.id)
      .in('action', PUNCH_ACTIONS)
      .order('created_at', { ascending: false })
      .limit(1);

    if (!state.currentUser) return; // signed out while this was loading
    const serverLog = !error && logs && logs.length > 0 ? logs[0] : null;
    if (serverLog) rememberLastPunch(state.currentUser.id, serverLog);
    // Use this device's record when the server can't be reached, or when a punch
    // made offline is still waiting to sync and is newer.
    const queued = queuedPunches().some((l) => l.user_id === state.currentUser.id);
    const deviceLog = error || queued ? lastPunchOnDevice(state.currentUser.id) : null;
    const lastLog =
      deviceLog && (!serverLog || new Date(deviceLog.created_at) > new Date(serverLog.created_at))
        ? deviceLog
        : serverLog;
    const lastAction = lastLog ? lastLog.action : 'OUT';
    let statusText = 'Clocked Out';
    let badgeClass = 'status-out';

    if (lastAction === 'IN' || lastAction === 'END_LUNCH' || lastAction === 'CLOCK_IN') {
      // Clocked In: can Clock Out or Start Lunch
      btnClockOut.style.display = 'flex';
      btnStartLunch.style.display = 'flex';

      const timeStr =
        lastLog
          ? new Date(lastLog.created_at).toLocaleTimeString('en-US', {
              hour: 'numeric',
              minute: '2-digit',
              hour12: true,
              timeZone: 'America/Chicago',
            })
          : '';
      statusText = `Clocked In since ${timeStr}`;
      badgeClass = 'status-in';
      if (grid) grid.className = 'clock-action-grid cols-2';
    } else if (lastAction === 'START_LUNCH') {
      // On Lunch: can only End Lunch
      btnEndLunch.style.display = 'flex';
      statusText = 'On Lunch Break';
      badgeClass = 'status-lunch';
      if (grid) grid.className = 'clock-action-grid cols-1';
    } else {
      // Clocked Out: can only Clock In
      btnClockIn.style.display = 'flex';
      statusText = 'Clocked Out';
      badgeClass = 'status-out';
      if (grid) grid.className = 'clock-action-grid cols-1';
      if (error && !lastLog) {
        // Offline with nothing to go on: never hide Clock Out from someone who
        // may be on the clock.
        btnClockOut.style.display = 'flex';
        statusText = 'Offline';
        if (grid) grid.className = 'clock-action-grid cols-2';
      }
    }

    // Remove any existing status badge
    const existingBadge = document.querySelector('.employee-status-badge');
    if (existingBadge) existingBadge.remove();

    // Insert new status badge into welcome card
    const welcomeCard = document.querySelector('.employee-welcome-card');
    if (welcomeCard) {
      const badgeHtml = `
        <div class="employee-status-badge ${badgeClass}">
          <span class="tc-status-dot"></span>
          <span>${statusText}</span>
        </div>
      `;
      welcomeCard.insertAdjacentHTML('beforeend', badgeHtml);
    }
  } catch (e) {
    console.error('Failed to update clock actions:', e);
    btnClockIn.style.display = 'flex'; // Safe fallback
  }
}

// --- PIN entry ---
// Every PIN change goes through here so the hidden input and the dots agree.
function setPin(value) {
  state.currentPin = value;
  const pinDisplay = document.getElementById('pin-display');
  if (pinDisplay) pinDisplay.value = value;
  const dots = document.getElementById('pin-dots');
  if (dots) {
    dots.querySelectorAll('.pin-dot').forEach((dot, i) => {
      dot.classList.toggle('filled', i < value.length);
    });
    dots.setAttribute('aria-label', `${value.length} of 4 digits entered`);
  }
}

function firstName(name) {
  return (name || '').trim().split(/\s+/)[0] || 'there';
}

function initials(name) {
  const parts = (name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '';
  const first = parts[0][0];
  const last = parts.length > 1 ? parts[parts.length - 1][0] : '';
  return (first + last).toUpperCase();
}

// --- Shift card + hours tiles ---
const TZ = 'America/Chicago';
const ON_CLOCK_ACTIONS = ['IN', 'END_LUNCH', 'CLOCK_IN'];
const PUNCH_ACTION_LIST = ['IN', 'OUT', 'START_LUNCH', 'END_LUNCH', 'CLOCK_IN', 'CLOCK_OUT'];
let summaryRequest = 0;

function formatClock12(hour, minute) {
  const h12 = hour % 12 || 12;
  return `${h12}:${String(minute).padStart(2, '0')} ${hour % 24 >= 12 ? 'PM' : 'AM'}`;
}

function formatDuration(minutes) {
  const m = Math.max(0, Math.round(minutes));
  const h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : `${m}m`;
}

function chicagoMinutesNow(now) {
  const parts = new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
    timeZone: TZ,
  }).formatToParts(now);
  const get = (type) => parseInt(parts.find((p) => p.type === type)?.value || '0', 10);
  return get('hour') * 60 + get('minute');
}

// Start of the two-week pay period that today falls in. getBiweeklyWeeks still
// returns the previous cycle on the first Wednesday, so step forward if needed.
function currentPayPeriodStart(now) {
  const { week1Start } = getBiweeklyWeeks(now);
  const start = new Date(week1Start);
  if (now.getTime() - start.getTime() >= 14 * 24 * 60 * 60 * 1000) {
    start.setDate(start.getDate() + 14);
  }
  return start;
}

function shiftNote(times, lastAction, nowMin) {
  const startMin = times.start.hour * 60 + times.start.minute;
  let endMin = times.end.hour * 60 + times.end.minute;
  if (times.isOvernight) endMin += 24 * 60;
  if (lastAction === 'START_LUNCH') return 'On lunch';
  if (ON_CLOCK_ACTIONS.includes(lastAction)) {
    return nowMin < endMin ? `${formatDuration(endMin - nowMin)} left` : 'Past shift end';
  }
  if (nowMin < startMin) return `Starts in ${formatDuration(startMin - nowMin)}`;
  if (nowMin < endMin) return 'Shift in progress';
  return 'Shift over';
}

function clearSessionSummary() {
  summaryRequest++;
  document.getElementById('tc-shift-card')?.classList.add('hidden');
  document.getElementById('tc-stats')?.classList.add('hidden');
}

async function loadSessionSummary(user) {
  clearSessionSummary();
  if (!user || user.is_salary || !window.supabaseClient) return;
  const request = summaryRequest;
  const now = new Date();
  const periodStart = currentPayPeriodStart(now);
  const weekStart = getStartOfWeek();
  const since = new Date(Math.min(periodStart.getTime(), weekStart.getTime()));

  try {
    const [logsRes, schedRes] = await Promise.all([
      window.supabaseClient
        .from('time_logs')
        .select('action, created_at')
        .eq('user_id', user.id)
        .in('action', PUNCH_ACTION_LIST)
        .gte('created_at', since.toISOString())
        .order('created_at', { ascending: true })
        .limit(1000),
      window.supabaseClient
        .from('schedules')
        .select('content')
        .neq('status', 'pending')
        .order('created_at', { ascending: false })
        .limit(5),
    ]);
    // Signed out, or a newer load started, while we waited.
    if (request !== summaryRequest || state.currentUser?.id !== user.id) return;

    const logs = logsRes.data || [];
    const lastAction = logs.length ? logs[logs.length - 1].action : null;
    // Count the open stretch up to now while still on the clock.
    const withNow = ON_CLOCK_ACTIONS.includes(lastAction)
      ? [...logs, { action: 'OUT', created_at: now.toISOString() }]
      : logs;
    const hoursSince = (from) =>
      calculateTotalHoursForLogs(withNow.filter((l) => new Date(l.created_at) >= from));

    if (!logsRes.error) {
      const todayStr = now.toLocaleDateString('en-CA', { timeZone: TZ });
      const todayStart = new Date(getChicagoIsoString(todayStr, 0));
      const set = (id, text) => {
        const el = document.getElementById(id);
        if (el) el.textContent = text;
      };
      set('tc-stat-today', formatDuration(hoursSince(todayStart) * 60));
      set('tc-stat-week', `${hoursSince(weekStart).toFixed(1)} h`);
      set('tc-stat-period', `${hoursSince(periodStart).toFixed(1)} h`);
      document.getElementById('tc-stats')?.classList.remove('hidden');
    }

    const shiftStr = schedRes.error ? null : findShiftForUser(schedRes.data, user.name, now, TZ);
    const shiftCard = document.getElementById('tc-shift-card');
    const shiftTime = document.getElementById('tc-shift-time');
    const shiftNoteEl = document.getElementById('tc-shift-note');
    if (shiftStr && shiftCard && shiftTime && shiftNoteEl) {
      const times = parseShiftTimes(shiftStr);
      if (times) {
        shiftTime.textContent = `${formatClock12(times.start.hour, times.start.minute)} – ${formatClock12(times.end.hour, times.end.minute)}`;
        shiftNoteEl.textContent = shiftNote(times, lastAction, chicagoMinutesNow(now));
      } else {
        const upper = String(shiftStr).trim().toUpperCase();
        shiftTime.textContent = upper === 'OFF' || upper === 'OC' ? 'Off today' : String(shiftStr);
        shiftNoteEl.textContent = '';
      }
      shiftCard.classList.remove('hidden');
    }
  } catch (err) {
    console.error('Failed to load shift summary:', err);
  }
}

// --- Punch confirmation ---
const PUNCH_DONE_TEXT = {
  IN: 'Clocked in',
  OUT: 'Clocked out',
  START_LUNCH: 'Lunch started',
  END_LUNCH: 'Back from lunch',
};
let confirmationTimer = null;

function hidePunchConfirmation() {
  const overlay = document.getElementById('clockin-overlay');
  if (overlay) overlay.classList.add('hidden');
  if (confirmationTimer) {
    clearTimeout(confirmationTimer);
    confirmationTimer = null;
  }
}

function showPunchConfirmation(action, name) {
  const overlay = document.getElementById('clockin-overlay');
  const loading = document.getElementById('clockin-loading');
  const success = document.getElementById('clockin-success');
  const message = document.getElementById('clockin-success-message');
  const detail = document.getElementById('clockin-success-detail');
  const label = PUNCH_DONE_TEXT[action] || 'Punch saved';
  if (!overlay || !success || !message) {
    showToast(`${label}!`);
    return;
  }
  const time = new Date().toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: TZ,
  });
  message.textContent = label;
  if (detail) detail.textContent = name ? `${firstName(name)} · ${time}` : time;
  if (loading) loading.classList.add('hidden');
  // Re-show the content so the checkmark animation plays again.
  success.classList.add('hidden');
  void success.offsetWidth;
  success.classList.remove('hidden');
  overlay.classList.remove('hidden');
  if (confirmationTimer) clearTimeout(confirmationTimer);
  confirmationTimer = setTimeout(hidePunchConfirmation, 2200);
}

function showUserSession(userData) {
  state.currentUser = userData;
  const pinPad = document.querySelector('.pin-pad');
  const pinDisplay = document.getElementById('pin-display');
  const actionButtons = document.getElementById('action-buttons');
  const employeeWelcome = document.getElementById('employee-welcome');
  const clockGrid = document.getElementById('clock-action-grid');
  const salaryMsg = document.getElementById('salary-employee-msg');

  if (employeeWelcome) employeeWelcome.textContent = `Hi, ${firstName(userData.name)}`;
  const avatar = document.getElementById('tc-avatar');
  if (avatar) avatar.textContent = initials(userData.name);
  if (pinPad) pinPad.classList.add('hidden');
  if (pinDisplay) pinDisplay.classList.add('hidden');
  if (clockGrid) clockGrid.style.display = userData.is_salary ? 'none' : '';
  if (salaryMsg) salaryMsg.style.display = userData.is_salary ? 'block' : 'none';
  if (actionButtons) actionButtons.classList.remove('hidden');
  document.body.classList.remove('logged-out');

  const btnGoToManager = document.getElementById('btn-go-to-manager');
  if (btnGoToManager) {
    const isManager =
      userData.role &&
      [
        'Admin',
        'Site Manager',
        'Assistant Site Manager',
        'Manager',
        'Supervisor',
        'Payroll',
      ].includes(userData.role);
    btnGoToManager.style.display = isManager ? 'flex' : 'none';
  }

  const isManager =
    userData.role &&
    [
      'Admin',
      'Site Manager',
      'Assistant Site Manager',
      'Manager',
      'Supervisor',
      'Payroll',
    ].includes(userData.role);
  const navManager = document.getElementById('nav-manager');
  if (navManager) {
    if (isManager) navManager.classList.remove('hidden');
    else navManager.classList.add('hidden');
  }

  const navTimesheet = document.getElementById('nav-timesheet');
  if (navTimesheet) {
    if (isManager) navTimesheet.classList.remove('hidden');
    else navTimesheet.classList.add('hidden');
  }

  // Hide login footer
  const loginFooter = document.getElementById('login-footer');
  if (loginFooter) loginFooter.classList.add('hidden');

  // Fetch status and update button states dynamically
  updateClockActions();
  loadSessionSummary(userData);
}

export function resetTimeclockState() {
  if (state.idleTimeout) {
    clearTimeout(state.idleTimeout);
    state.idleTimeout = null;
  }
  stopCamera();
  setPin('');
  clearSessionSummary();

  const btnGoToManager = document.getElementById('btn-go-to-manager');
  if (btnGoToManager) btnGoToManager.style.display = 'none';

  const navManager = document.getElementById('nav-manager');
  if (navManager) navManager.classList.remove('hidden');

  const navTimesheet = document.getElementById('nav-timesheet');
  if (navTimesheet) navTimesheet.classList.remove('hidden');

  const modalAnnouncement = document.getElementById('modal-announcement');
  if (modalAnnouncement) modalAnnouncement.classList.add('hidden');

  const saved = localStorage.getItem('lcw_web_user');
  if (saved) {
    try {
      const userData = JSON.parse(saved);
      showUserSession(userData);
      if (
        userData.role &&
        [
          'Admin',
          'Site Manager',
          'Assistant Site Manager',
          'Manager',
          'Supervisor',
          'Payroll',
        ].includes(userData.role)
      ) {
        import('./manager.js').then(({ unlockManagerByPin }) => unlockManagerByPin(userData));
      }
      resetIdleTimeout();
      return;
    } catch {
      localStorage.removeItem('lcw_web_user');
    }
  }

  state.currentUser = null;
  const pinDisplay = document.getElementById('pin-display');
  const pinPad = document.querySelector('.pin-pad');
  const actionButtons = document.getElementById('action-buttons');

  if (pinDisplay) {
    pinDisplay.value = '';
  }
  if (pinPad) pinPad.classList.remove('hidden');
  if (pinDisplay) pinDisplay.classList.remove('hidden');
  if (actionButtons) actionButtons.classList.add('hidden');
  document.body.classList.add('logged-out');

  // Show login footer
  const loginFooter = document.getElementById('login-footer');
  if (loginFooter) loginFooter.classList.remove('hidden');

  // Clean status badge
  const existingBadge = document.querySelector('.employee-status-badge');
  if (existingBadge) existingBadge.remove();
}

export function signOut() {
  endSession(state.currentUser?.token);
  localStorage.removeItem('lcw_web_user');
  if (state.idleTimeout) {
    clearTimeout(state.idleTimeout);
    state.idleTimeout = null;
  }
  stopCamera();
  setPin('');
  clearSessionSummary();
  state.currentUser = null;

  const pinDisplay = document.getElementById('pin-display');
  const pinPad = document.querySelector('.pin-pad');
  const actionButtons = document.getElementById('action-buttons');
  const modalAnnouncement = document.getElementById('modal-announcement');

  if (pinDisplay) {
    pinDisplay.value = '';
  }
  if (pinPad) pinPad.classList.remove('hidden');
  if (pinDisplay) pinDisplay.classList.remove('hidden');
  if (actionButtons) actionButtons.classList.add('hidden');
  if (modalAnnouncement) modalAnnouncement.classList.add('hidden');
  document.body.classList.add('logged-out');

  // Show login footer
  const loginFooter = document.getElementById('login-footer');
  if (loginFooter) loginFooter.classList.remove('hidden');

  // Clean status badge
  const existingBadge = document.querySelector('.employee-status-badge');
  if (existingBadge) existingBadge.remove();

  import('./manager.js').then(({ logoutManager }) => logoutManager());
}

// Only one punch may be in progress at a time. The clock buttons stay visible
// while the WiFi, schedule and last-punch checks wait on the network, so a
// double-tap used to run two punches side by side; both saw the same last
// punch and both inserted, leaving duplicate IN/OUT rows.
let punchInProgress = false;
async function runPunch(fn) {
  if (punchInProgress) return;
  punchInProgress = true;
  try {
    await fn();
  } finally {
    punchInProgress = false;
  }
}

// --- Log Time ---
export async function logTime(action, tips = 0) {
  if (!state.currentUser) return;

  const btnMap = {
    IN: 'btn-clock-in',
    OUT: 'btn-clock-out',
    START_LUNCH: 'btn-start-lunch',
    END_LUNCH: 'btn-end-lunch',
  };
  const btn = document.getElementById(btnMap[action]);
  if (btn) {
    btn.disabled = true;
    btn.style.opacity = '0.5';
  }

  try {
    // Make sure remote settings (geofence radius, WiFi lock) are loaded before
    // we run any location/WiFi gate, so the first punch after page load doesn't
    // race the initial fetch and get checked against the hardcoded defaults.
    await state.settingsReady;

    if (navigator.onLine) {
      const PUNCH_ACTIONS = ['IN', 'OUT', 'START_LUNCH', 'END_LUNCH', 'CLOCK_IN', 'CLOCK_OUT'];
      const { data: lastLog, error: logErr } = await window.supabaseClient
        .from('time_logs')
        .select('action')
        .eq('user_id', state.currentUser.id)
        .in('action', PUNCH_ACTIONS)
        .order('created_at', { ascending: false })
        .limit(1);

      // Skip validation only on a query error (offline-style fallback);
      // otherwise enforce the shared transition rules.
      if (!logErr) {
        const last = lastLog && lastLog.length > 0 ? lastLog[0].action : null;
        const err = getPunchTransitionError(last, action);
        if (err) throw new Error(err);
      }
    }

    const location = await checkLocation();

    if (!navigator.onLine) {
      const offlineLogs = queuedPunches();
      // Can't reach the server to confirm the true last punch, but we can still
      // check against this person's last punch known to this device.
      const lastPunch = lastPunchOnDevice(state.currentUser.id);
      if (lastPunch) {
        const err = getPunchTransitionError(lastPunch.action, action);
        if (err) throw new Error(err);
      }
      const offlineEntry = {
        user_id: state.currentUser.id,
        action,
        created_at: new Date().toISOString(),
        // Lets this punch upload as this person even if someone else is signed in
        // by then. Removed before it's sent.
        token: state.currentUser.token,
      };
      if (location) {
        offlineEntry.punch_lat = location.lat;
        offlineEntry.punch_lon = location.lon;
        offlineEntry.punch_accuracy = location.accuracy;
      }
      if (action === 'OUT' && tips > 0) offlineEntry.tips_declared = tips;
      offlineLogs.push(offlineEntry);
      localStorage.setItem('offlineLogs', JSON.stringify(offlineLogs));
      showToast(`Offline: Saved ${action.replace('_', ' ')} locally.`);
      resetTimeclockState();
      return;
    }

    await ensureCameraReady();
    const photoData = capturePhoto();
    const payload = { user_id: state.currentUser.id, action };
    if (photoData) payload.photo_base64 = photoData;
    if (location) {
      payload.punch_lat = location.lat;
      payload.punch_lon = location.lon;
      payload.punch_accuracy = location.accuracy;
    }
    if (action === 'OUT' && tips > 0) payload.tips_declared = tips;

    const { error } = await window.supabaseClient.from('time_logs').insert([payload]);
    if (error) throw error;

    showPunchConfirmation(action, state.currentUser?.name);
    resetTimeclockState();

    if (state.managerLoggedIn) {
      const { loadTimesheets } = await import('./manager.js');
      loadTimesheets();
    }
  } catch (err) {
    showToast(err.message || 'Error saving log.', 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.style.opacity = '1';
    }
  }
}

// --- Offline Sync ---
// 'load' and 'online' can both fire; a second sync running alongside the first
// would upload the same queued punches twice.
let offlineSyncInProgress = false;

// Uploads each person's punches as that person. Returns the ones that couldn't
// be sent; they stay on this device.
async function uploadPunches(punches) {
  const failed = [];
  for (const userId of [...new Set(punches.map((p) => p.user_id))]) {
    const mine = punches.filter((p) => p.user_id === userId);
    // Their sign-in from when they punched, or since then, or a manager's.
    const tokens = [
      ...mine.map((p) => p.token),
      state.currentUser?.id === userId ? state.currentUser.token : null,
      state.currentManager?.token,
    ];
    const rows = mine.map(({ token: _token, ...row }) => row);
    let sent = false;
    for (const token of new Set(tokens.filter(Boolean))) {
      const { error } = await window.supabaseClient
        .from('time_logs')
        .insert(rows)
        .setHeader('x-staff-token', token);
      if (!error) {
        sent = true;
        break;
      }
      console.error('Offline punch upload failed:', error);
      // Try another sign-in only when this one was refused. After a dropped
      // connection the punch may have arrived, and sending it again would double it.
      if (error.code !== '42501') break;
    }
    if (!sent) failed.push(...mine);
  }
  return failed;
}

export async function syncOfflineLogs() {
  if (offlineSyncInProgress) return;
  const offlineLogs = JSON.parse(localStorage.getItem('offlineLogs') || '[]');
  if (offlineLogs.length === 0 || !navigator.onLine) return;

  offlineSyncInProgress = true;
  showToast(`Syncing ${offlineLogs.length} offline punches...`);
  try {
    const failed = await uploadPunches(offlineLogs);
    // Keep what didn't upload, and any punch queued while this was running.
    const remaining = [...failed, ...queuedPunches().slice(offlineLogs.length)];
    if (remaining.length > 0) localStorage.setItem('offlineLogs', JSON.stringify(remaining));
    else localStorage.removeItem('offlineLogs');
    if (failed.length > 0) {
      showToast(
        `${failed.length} offline punch${failed.length === 1 ? '' : 'es'} not sent yet. Enter your PIN, or ask a manager to sign in here.`,
        'error',
      );
    } else {
      showToast('Offline punches synced successfully!');
    }
    if (state.currentUser && !state.currentUser.is_salary) {
      updateClockActions();
    }
    if (state.managerLoggedIn) {
      const { loadTimesheets } = await import('./manager.js');
      loadTimesheets();
    }
  } catch (err) {
    console.error('Failed to sync offline logs:', err);
    showToast('Failed to sync offline punches. Will retry when online.', 'error');
  } finally {
    offlineSyncInProgress = false;
  }
}

// --- Digital Timesheet Signing ---
function initTimesheetSigning() {
  const btnShowSignTimesheet = document.getElementById('btn-show-sign-timesheet');
  const modalSignTimesheet = document.getElementById('modal-sign-timesheet');
  const signTimesheetBody = document.getElementById('sign-timesheet-body');
  const signTimesheetLoading = document.getElementById('sign-timesheet-loading');
  const signTimesheetTotal = document.getElementById('sign-timesheet-total');
  const btnCancelSign = document.getElementById('btn-cancel-sign');
  const btnApproveSign = document.getElementById('btn-approve-sign');

  if (btnShowSignTimesheet) {
    btnShowSignTimesheet.addEventListener('click', async () => {
      if (!state.currentUser) return;
      modalSignTimesheet.classList.remove('hidden');
      signTimesheetBody.innerHTML = '';
      signTimesheetLoading.classList.remove('hidden');
      signTimesheetTotal.textContent = '0.00';
      stopCamera();

      try {
        const { getStartOfWeek } = await import('./utils.js');
        const weekStart = getStartOfWeek();
        const { data, error } = await window.supabaseClient
          .from('time_logs')
          .select(
            'id, user_id, action, created_at, edited_by_manager, punch_lat, punch_lon, punch_accuracy',
          )
          .eq('user_id', state.currentUser.id)
          .gte('created_at', weekStart.toISOString())
          .order('created_at', { ascending: true });

        if (error) throw error;
        signTimesheetLoading.classList.add('hidden');

        let html = '';
        data.forEach((log) => {
          if (log.action === 'TIMESHEET_APPROVED') return;
          const d = new Date(log.created_at);
          const dateStr = d.toLocaleDateString('en-US');
          const timeStr = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
          const colors = {
            IN: 'var(--success)',
            CLOCK_IN: 'var(--success)',
            OUT: 'var(--danger)',
            CLOCK_OUT: 'var(--danger)',
            START_LUNCH: 'var(--warning)',
            END_LUNCH: 'var(--primary)',
          };
          const color = colors[log.action] || 'var(--text)';
          html += `<tr style="border-bottom:1px solid var(--border);">
            <td style="padding:8px 5px;">${dateStr}</td>
            <td style="padding:8px 5px;color:${color};font-weight:bold;">${log.action.replace('_', ' ')}</td>
            <td style="padding:8px 5px;">${timeStr}</td>
          </tr>`;
        });

        signTimesheetBody.innerHTML =
          html ||
          '<tr><td colspan="3" style="text-align:center;padding:20px;color:var(--text-muted);">No logs found for this week.</td></tr>';
        signTimesheetTotal.textContent = calculateTotalHoursForLogs(data).toFixed(2);
      } catch (err) {
        if (signTimesheetLoading) signTimesheetLoading.textContent = 'Error loading logs.';
        showToast('Failed to load timesheet data.', 'error');
      }
    });
  }

  if (btnCancelSign) {
    btnCancelSign.addEventListener('click', () => {
      modalSignTimesheet.classList.add('hidden');
      startCamera();
    });
  }

  if (btnApproveSign) {
    btnApproveSign.addEventListener('click', async () => {
      if (!state.currentUser) return;
      btnApproveSign.disabled = true;
      btnApproveSign.textContent = 'Approving...';
      try {
        const { error } = await window.supabaseClient
          .from('time_logs')
          .insert([{ user_id: state.currentUser.id, action: 'TIMESHEET_APPROVED' }]);
        if (error) throw error;
        showToast('Timesheet Digitally Signed!');
        modalSignTimesheet.classList.add('hidden');
        resetTimeclockState();
      } catch (err) {
        showToast('Failed to sign timesheet.', 'error');
      } finally {
        btnApproveSign.disabled = false;
        btnApproveSign.textContent = 'Digitally Sign & Approve';
      }
    });
  }
}

// --- Missed Punch Request ---
function initMissedPunchRequest() {
  const btnShow = document.getElementById('btn-show-missed-punch');
  const modal = document.getElementById('modal-missed-punch');
  const actionSel = document.getElementById('missed-punch-action');
  const datetimeInput = document.getElementById('missed-punch-datetime');
  const reasonInput = document.getElementById('missed-punch-reason');
  const btnCancel = document.getElementById('btn-cancel-missed-punch');
  const btnSubmit = document.getElementById('btn-submit-missed-punch');

  if (btnShow) {
    btnShow.addEventListener('click', () => {
      if (!state.currentUser || !modal) return;
      stopCamera();
      if (actionSel) actionSel.value = 'OUT';
      if (reasonInput) reasonInput.value = '';
      // Default to now (in local time, which the kiosk runs in) so the employee
      // only has to adjust the time back to when they forgot to punch.
      if (datetimeInput) {
        const now = new Date();
        datetimeInput.value = new Date(now.getTime() - now.getTimezoneOffset() * 60000)
          .toISOString()
          .slice(0, 16);
      }
      modal.classList.remove('hidden');
    });
  }

  if (btnCancel) {
    btnCancel.addEventListener('click', () => {
      if (modal) modal.classList.add('hidden');
      startCamera();
    });
  }

  if (btnSubmit) {
    btnSubmit.addEventListener('click', async () => {
      if (!state.currentUser) return;
      const action = actionSel ? actionSel.value : '';
      const when = datetimeInput && datetimeInput.value ? new Date(datetimeInput.value) : null;

      const validationError = getMissedPunchRequestError(action, when);
      if (validationError) {
        showToast(validationError, 'error');
        return;
      }

      btnSubmit.disabled = true;
      btnSubmit.textContent = 'Sending...';
      try {
        const { error } = await window.supabaseClient.from('missed_punch_requests').insert([
          {
            user_id: state.currentUser.id,
            employee_name: state.currentUser.name,
            action,
            punch_at: when.toISOString(),
            reason: reasonInput && reasonInput.value.trim() ? reasonInput.value.trim() : null,
            status: 'pending',
          },
        ]);
        if (error) throw error;
        showToast('Request sent — a manager will review it.');
        if (modal) modal.classList.add('hidden');
        startCamera();
      } catch (err) {
        showToast('Failed to send request.', 'error');
      } finally {
        btnSubmit.disabled = false;
        btnSubmit.textContent = 'Send Request';
      }
    });
  }
}

// --- Module Init ---
export function init() {
  setInterval(updateClock, 1000);
  updateClock();

  window.addEventListener('online', syncOfflineLogs);
  window.addEventListener('load', syncOfflineLogs);
  document.addEventListener('click', () => {
    if (state.currentUser && !state.managerLoggedIn) resetIdleTimeout();
  });

  // PIN pad
  const pinBtns = document.querySelectorAll('.pin-btn:not(.btn-clear):not(.btn-primary)');
  const btnClear = document.getElementById('btn-clear');
  const btnSubmit = document.getElementById('btn-submit');
  const btnCancelAction = document.getElementById('btn-cancel-action');

  const btnGoToManager = document.getElementById('btn-go-to-manager');
  if (btnGoToManager) {
    btnGoToManager.addEventListener('click', async () => {
      if (state.currentUser) {
        const { unlockManagerByPin } = await import('./manager.js');
        unlockManagerByPin(state.currentUser);
        // Unlocking only reveals the dashboard element; we still need to make
        // the manager view active so it actually shows on screen.
        if (window.switchView) window.switchView('manager');
      }
    });
  }

  pinBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.currentPin.length < 4) setPin(state.currentPin + btn.dataset.val);
    });
  });

  if (btnClear) {
    btnClear.addEventListener('click', () => setPin(''));
  }

  if (btnSubmit) {
    btnSubmit.addEventListener('click', async () => {
      if (state.currentPin.length !== 4) {
        showToast('PIN must be 4 digits', 'error');
        return;
      }
      try {
        const { user: data, error } = await loginWithPin(state.currentPin);
        if (error) {
          showToast(error, 'error');
          setPin('');
          return;
        }

        localStorage.setItem('lcw_web_user', JSON.stringify(data));
        showUserSession(data);
        fetchSettings();
        syncOfflineLogs();

        // Management roles unlock their sections via PIN (no username/password needed)
        if (
          data.role &&
          [
            'Admin',
            'Site Manager',
            'Assistant Site Manager',
            'Manager',
            'Supervisor',
            'Payroll',
          ].includes(data.role)
        ) {
          const { unlockManagerByPin } = await import('./manager.js');
          unlockManagerByPin(data);
        }

        if (!data.is_salary) {
          startCamera();
        }
        resetIdleTimeout();
      } catch (err) {
        showToast('Network error. Check configuration.', 'error');
        setPin('');
      }
    });
  }

  if (btnCancelAction) btnCancelAction.addEventListener('click', resetTimeclockState);

  // Typing the PIN on a keyboard works too, while the sign-in screen is up.
  document.addEventListener('keydown', (e) => {
    if (!document.body.classList.contains('logged-out')) return;
    if (!document.getElementById('view-timeclock')?.classList.contains('active')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (
      e.target instanceof Element &&
      e.target.closest('input, textarea, select, [contenteditable]')
    )
      return;
    if (document.querySelector('.modal:not(.hidden)')) return;
    if (/^[0-9]$/.test(e.key)) {
      if (state.currentPin.length < 4) setPin(state.currentPin + e.key);
    } else if (e.key === 'Backspace') {
      setPin(state.currentPin.slice(0, -1));
    } else if (e.key === 'Enter') {
      if (btnSubmit) btnSubmit.click();
    } else {
      return;
    }
    e.preventDefault();
  });

  const clockinOverlay = document.getElementById('clockin-overlay');
  if (clockinOverlay) clockinOverlay.addEventListener('click', hidePunchConfirmation);

  // Clock in/out buttons
  const btnClockIn = document.getElementById('btn-clock-in');
  const btnClockOut = document.getElementById('btn-clock-out');
  const btnStartLunch = document.getElementById('btn-start-lunch');
  const btnEndLunch = document.getElementById('btn-end-lunch');
  const btnForgotPin = document.getElementById('btn-forgot-pin');

  // Early clock-in modal handlers
  const modalEarlyClockin = document.getElementById('modal-early-clockin');
  const btnCancelEarlyClockin = document.getElementById('btn-cancel-early-clockin');
  const btnRequestEarlyClockin = document.getElementById('btn-request-early-clockin');

  if (btnCancelEarlyClockin) {
    btnCancelEarlyClockin.addEventListener('click', () => {
      if (modalEarlyClockin) modalEarlyClockin.classList.add('hidden');
    });
  }

  if (btnRequestEarlyClockin) {
    btnRequestEarlyClockin.addEventListener('click', async () => {
      if (!state.currentUser || !modalEarlyClockin) return;
      btnRequestEarlyClockin.disabled = true;
      btnRequestEarlyClockin.textContent = 'Requesting...';
      try {
        const { error } = await window.supabaseClient.from('early_clockin_approvals').insert([
          {
            user_id: state.currentUser.id,
            employee_name: state.currentUser.name,
            shift_date: modalEarlyClockin.dataset.shiftDate,
            shift_start: modalEarlyClockin.dataset.shiftStart,
            status: 'pending',
          },
        ]);
        if (error) throw error;
        showToast('Request sent — check with your manager.', 'warning');
        modalEarlyClockin.classList.add('hidden');
      } catch (err) {
        showToast('Failed to send request.', 'error');
      } finally {
        btnRequestEarlyClockin.disabled = false;
        btnRequestEarlyClockin.textContent = 'Request Approval';
      }
    });
  }

  async function checkWifiLock() {
    // Wait for the WiFi-lock setting to load before deciding, so an early punch
    // isn't evaluated against the default (lock disabled).
    await state.settingsReady;
    if (!state.WIFI_LOCK_ENABLED) return true;
    try {
      const res = await fetch('https://api4.ipify.org?format=json');
      const data = await res.json();
      if (data && data.ip && state.WIFI_IP_ADDRESS) {
        if (data.ip.trim() === state.WIFI_IP_ADDRESS.trim()) return true;
      }
    } catch (e) {
      console.warn('IP check failed', e);
    }
    showToast('You must be connected to the shop WiFi to punch the clock.', 'error');
    return false;
  }

  async function checkAndClockIn() {
    if (!state.currentUser) return;
    const wifiOk = await checkWifiLock();
    if (!wifiOk) return;
    if (!state.EARLY_CLOCKIN_BLOCK_ENABLED) {
      await logTime('IN');
      return;
    }
    try {
      const now = new Date();
      const chicagoNow = new Date(now.toLocaleString('en-US', { timeZone: 'America/Chicago' }));
      const currentTotalMin = chicagoNow.getHours() * 60 + chicagoNow.getMinutes();
      const todayStr = `${chicagoNow.getFullYear()}-${String(chicagoNow.getMonth() + 1).padStart(2, '0')}-${String(chicagoNow.getDate()).padStart(2, '0')}`;

      const { data: schedules } = await window.supabaseClient
        .from('schedules')
        .select('content')
        .neq('status', 'pending')
        .order('created_at', { ascending: false })
        .limit(5);

      const shiftStr = findShiftForUser(schedules, state.currentUser.name, now, 'America/Chicago');
      if (shiftStr) {
        const startTime = parseShiftStartTime(shiftStr);
        if (startTime) {
          const shiftTotalMin = startTime.hour * 60 + startTime.minute;
          const GRACE_MIN = 5;

          if (currentTotalMin < shiftTotalMin - GRACE_MIN) {
            // Early — check for existing approval
            const { data: approval } = await window.supabaseClient
              .from('early_clockin_approvals')
              .select('status')
              .eq('user_id', state.currentUser.id)
              .eq('shift_date', todayStr)
              .order('requested_at', { ascending: false })
              .limit(1);

            const approvalStatus = approval?.[0]?.status;
            if (approvalStatus !== 'approved') {
              const ampm = startTime.hour >= 12 ? 'PM' : 'AM';
              const h12 = startTime.hour % 12 || 12;
              const shiftDisplay = `${h12}:${String(startTime.minute).padStart(2, '0')} ${ampm}`;

              if (approvalStatus === 'pending') {
                showToast(
                  `Shift starts at ${shiftDisplay}. Approval pending — check with your manager.`,
                  'warning',
                );
                return;
              }
              if (approvalStatus === 'denied') {
                showToast(
                  `Early clock-in was denied. Your shift starts at ${shiftDisplay}.`,
                  'error',
                );
                return;
              }

              // No request yet — prompt
              if (modalEarlyClockin) {
                const el = document.getElementById('early-clockin-shift-start');
                if (el) el.textContent = shiftDisplay;
                modalEarlyClockin.dataset.shiftDate = todayStr;
                modalEarlyClockin.dataset.shiftStart = shiftDisplay;
                modalEarlyClockin.classList.remove('hidden');
              } else {
                showToast(
                  `Shift starts at ${shiftDisplay}. Request early clock-in from a manager.`,
                  'error',
                );
              }
              return;
            }
          }
        }
      }
    } catch (e) {
      console.error('Early clock-in check failed — allowing clock-in:', e);
    }
    await logTime('IN');
  }

  if (btnClockIn) btnClockIn.addEventListener('click', () => runPunch(checkAndClockIn));
  if (btnStartLunch)
    btnStartLunch.addEventListener('click', () =>
      runPunch(async () => {
        if (await checkWifiLock()) await logTime('START_LUNCH');
      }),
    );
  if (btnEndLunch)
    btnEndLunch.addEventListener('click', () =>
      runPunch(async () => {
        if (await checkWifiLock()) await logTime('END_LUNCH');
      }),
    );

  if (btnClockOut) {
    btnClockOut.addEventListener('click', () =>
      runPunch(async () => {
        if (!(await checkWifiLock())) return;
        const modal = document.getElementById('modal-tip-declaration');
        const tipInput = document.getElementById('tip-amount-input');
        if (modal && tipInput) {
          modal.classList.remove('hidden');
          tipInput.value = '';
          tipInput.focus();
          stopCamera();
        } else {
          await logTime('OUT');
        }
      }),
    );
  }

  const btnSkipTips = document.getElementById('btn-skip-tips');
  const btnSubmitTips = document.getElementById('btn-submit-tips');
  const tipAmountInput = document.getElementById('tip-amount-input');
  const modalTipDeclaration = document.getElementById('modal-tip-declaration');

  if (btnSkipTips) {
    btnSkipTips.addEventListener('click', () => {
      if (modalTipDeclaration) modalTipDeclaration.classList.add('hidden');
      startCamera();
      runPunch(() => logTime('OUT', 0));
    });
  }

  if (btnSubmitTips) {
    btnSubmitTips.addEventListener('click', () => {
      if (modalTipDeclaration) modalTipDeclaration.classList.add('hidden');
      startCamera();
      const tips = parseFloat(tipAmountInput ? tipAmountInput.value : '0') || 0;
      runPunch(() => logTime('OUT', tips));
    });
  }

  // Forgot PIN
  if (btnForgotPin) {
    const modalForgotPin = document.getElementById('modal-forgot-pin');
    const forgotPinName = document.getElementById('forgot-pin-name');
    const forgotPinNew = document.getElementById('forgot-pin-new');
    const btnCancelForgot = document.getElementById('btn-cancel-forgot');
    const btnSubmitForgot = document.getElementById('btn-submit-forgot');

    btnForgotPin.addEventListener('click', () => {
      if (modalForgotPin) modalForgotPin.classList.remove('hidden');
    });

    if (btnCancelForgot) {
      btnCancelForgot.addEventListener('click', () => {
        if (modalForgotPin) modalForgotPin.classList.add('hidden');
        if (forgotPinName) forgotPinName.value = '';
        if (forgotPinNew) forgotPinNew.value = '';
      });
    }

    if (btnSubmitForgot) {
      btnSubmitForgot.addEventListener('click', async () => {
        const name = forgotPinName ? forgotPinName.value.trim() : '';
        const newPin = forgotPinNew ? forgotPinNew.value : '';
        if (!name || !/^\d{4}$/.test(newPin)) {
          showToast('Enter your name and a 4-digit PIN', 'error');
          return;
        }
        try {
          const result = await callServer('staff_request_reset', {
            p_kind: 'pin',
            p_name: name,
            p_value: newPin,
          });
          if (result === 'not_found' || result === 'too_many') {
            showToast(
              result === 'not_found' ? 'User not found' : 'Too many requests. Try again in an hour.',
              'error',
            );
            return;
          }
          if (result !== 'ok') throw new Error(result);

          showToast('PIN change requested! Waiting for manager approval.');
          if (modalForgotPin) modalForgotPin.classList.add('hidden');
          if (forgotPinName) forgotPinName.value = '';
          if (forgotPinNew) forgotPinNew.value = '';
        } catch (err) {
          showToast('Failed to request PIN change.', 'error');
        }
      });
    }
  }

  // Midnight sweep + checklist purge
  async function performMidnightSweep() {
    try {
      const { data: users, error: uErr } = await window.supabaseClient
        .from('users')
        .select('id, name, is_salary');
      if (uErr || !users) return;

      const { data: schedules } = await window.supabaseClient
        .from('schedules')
        .select('content')
        .neq('status', 'pending')
        .order('created_at', { ascending: false })
        .limit(5);

      const TZ = 'America/Chicago';
      const now = new Date();

      const PUNCH_ACTIONS = ['IN', 'OUT', 'START_LUNCH', 'END_LUNCH', 'CLOCK_IN', 'CLOCK_OUT'];

      for (const u of users) {
        if (u.is_salary) continue;

        const { data: latestLog, error: logErr } = await window.supabaseClient
          .from('time_logs')
          .select('action, created_at')
          .eq('user_id', u.id)
          .in('action', PUNCH_ACTIONS)
          .order('created_at', { ascending: false })
          .limit(1);

        if (!logErr && latestLog && latestLog.length > 0) {
          const log = latestLog[0];
          // Any action that leaves the employee on the clock needs an auto
          // clock-out. END_LUNCH (returned from lunch) counts as clocked in
          // everywhere else in the app — see updateClockActions and the logTime
          // validation — so it must be swept too. Without it, an employee who
          // comes back from lunch and forgets to clock out is never closed out
          // and stays "Clocked In" across days, corrupting their hours and
          // hiding the Clock In button on their next shift.
          if (
            log.action === 'IN' ||
            log.action === 'END_LUNCH' ||
            log.action === 'CLOCK_IN' ||
            log.action === 'START_LUNCH'
          ) {
            const logDate = new Date(log.created_at);

            // Match by calendar date (not bare "Fri") so next/last week's grid
            // cannot supply a morning end like 7-2 while today's cell is 1-8.
            const userShiftStr = findShiftForUser(schedules, u.name, logDate, TZ);

            // Only sweep if the employee has actually FORGOTTEN to clock out
            if (hasForgottenClockOut(logDate, userShiftStr, now)) {
              // Manager deleted a prior System Auto-Sweep for this open IN —
              // do not recreate it.
              const { data: cleared } = await window.supabaseClient
                .from('time_logs')
                .select('id')
                .eq('user_id', u.id)
                .eq('action', AUTO_SWEEP_CLEARED_ACTION)
                .gt('created_at', log.created_at)
                .limit(1);
              if (cleared?.length) continue;

              // Re-read latest punch to avoid duplicate OUTs when multiple
              // dashboards run the hourly sweep at the same time.
              const { data: latestRecheck } = await window.supabaseClient
                .from('time_logs')
                .select('action, created_at')
                .eq('user_id', u.id)
                .in('action', PUNCH_ACTIONS)
                .order('created_at', { ascending: false })
                .limit(1);
              const stillOpen =
                latestRecheck?.[0] &&
                (latestRecheck[0].action === 'IN' ||
                  latestRecheck[0].action === 'END_LUNCH' ||
                  latestRecheck[0].action === 'CLOCK_IN' ||
                  latestRecheck[0].action === 'START_LUNCH') &&
                latestRecheck[0].created_at === log.created_at;
              if (!stillOpen) continue;

              const autoOutIso = getAutoOutIso(logDate, userShiftStr);

              // Refuse backdated OUTs that sit before punches already on the
              // timesheet (e.g. stale 8am sweep after today's 11am clock-in).
              const { data: afterOpen } = await window.supabaseClient
                .from('time_logs')
                .select('action, created_at')
                .eq('user_id', u.id)
                .in('action', PUNCH_ACTIONS)
                .gt('created_at', log.created_at)
                .limit(20);
              if (!isSafeAutoSweepOutInsert(log.created_at, autoOutIso, afterOpen)) continue;

              await window.supabaseClient.from('time_logs').insert({
                user_id: u.id,
                action: 'OUT',
                created_at: autoOutIso,
                edited_by_manager: SYSTEM_AUTO_SWEEP_LABEL,
              });
            }
          }
        }
      }

      await removeDoubleTapPunches(users);
      await fixExistingBadAutoSweeps(users, schedules);
    } catch (e) {
      console.error('Sweep failed:', e);
    }
  }

  // Remove accidental double-taps from each person's recent punches.
  async function removeDoubleTapPunches(users) {
    try {
      const since = new Date(Date.now() - 3 * 24 * 3600000).toISOString();
      for (const u of users) {
        const { data: logs, error } = await window.supabaseClient
          .from('time_logs')
          .select('id, action, created_at, edited_by_manager')
          .eq('user_id', u.id)
          .in('action', ['IN', 'OUT', 'START_LUNCH', 'END_LUNCH', 'CLOCK_IN', 'CLOCK_OUT'])
          .gte('created_at', since)
          .order('created_at', { ascending: true })
          .limit(200);
        if (error || !logs || logs.length < 2) continue;

        const toDelete = findDoubleTapPunchIds(logs);
        if (toDelete.length > 0) {
          await window.supabaseClient.from('time_logs').delete().in('id', toDelete);
        }
      }
    } catch (e) {
      console.error('Failed to remove double-tap punches:', e);
    }
  }

  async function fixExistingBadAutoSweeps(users, schedules) {
    try {
      const TZ = 'America/Chicago';
      const PUNCH_ACTIONS = ['IN', 'OUT', 'START_LUNCH', 'END_LUNCH', 'CLOCK_IN', 'CLOCK_OUT'];
      const IN_LIKE = ['IN', 'CLOCK_IN', 'END_LUNCH', 'START_LUNCH'];
      const PAGE = 200;
      const MAX_PAGES = 10; // up to 2000 recent System Auto-Sweep rows
      const allBad = [];
      for (let page = 0; page < MAX_PAGES; page++) {
        const from = page * PAGE;
        const to = from + PAGE - 1;
        const { data: badSweeps, error: sweepErr } = await window.supabaseClient
          .from('time_logs')
          .select('id, user_id, created_at')
          .eq('edited_by_manager', SYSTEM_AUTO_SWEEP_LABEL)
          // Only as far back as the 5 schedules loaded above can vouch for:
          // older payroll records must not be changed.
          .gte('created_at', new Date(Date.now() - 35 * 86400000).toISOString())
          .order('created_at', { ascending: false })
          .range(from, to);
        if (sweepErr) return;
        if (!badSweeps?.length) break;
        allBad.push(...badSweeps);
        if (badSweeps.length < PAGE) break;
      }

      if (allBad.length === 0) return;

      for (const sweepLog of allBad) {
        const user = users.find((u) => u.id === sweepLog.user_id);
        const sweepDate = new Date(sweepLog.created_at);

        // Wrong AM auto-outs are often backdated BEFORE the real afternoon IN
        // (e.g. OUT at 8:00 AM, IN at 1:59 PM). Search a wide window, not only
        // punches with created_at < sweep.
        const windowStart = new Date(sweepDate.getTime() - 20 * 3600000).toISOString();
        const windowEnd = new Date(sweepDate.getTime() + 20 * 3600000).toISOString();

        const { data: nearbyLogs } = await window.supabaseClient
          .from('time_logs')
          .select('action, created_at')
          .eq('user_id', sweepLog.user_id)
          .in('action', PUNCH_ACTIONS)
          .gte('created_at', windowStart)
          .lte('created_at', windowEnd)
          .order('created_at', { ascending: true });

        if (!nearbyLogs?.length) continue;

        const candidateIns = nearbyLogs.filter(
          (l) =>
            IN_LIKE.includes(l.action) && new Date(l.created_at).getTime() <= sweepDate.getTime(),
        );
        if (!candidateIns.length) continue;

        let best = null;
        for (const inLog of candidateIns) {
          const inDate = new Date(inLog.created_at);
          const userShiftStr = findShiftForUser(schedules, user?.name, inDate, TZ);
          // Only rewrite when we have a parseable scheduled end — never treat
          // the store-close fallback as authority over an existing labeled sweep
          // (that rewrote legitimate morning 7-2 outs to 8pm on schedule miss).
          if (!userShiftStr || !parseShiftTimes(userShiftStr)) continue;

          const correctAutoOutIso = getAutoOutIso(inDate, userShiftStr);
          const correctMs = new Date(correctAutoOutIso).getTime();
          const sweepMs = sweepDate.getTime();
          const delta = Math.abs(correctMs - sweepMs);
          // Ignore tiny skew; only heal clearly wrong stamps (e.g. 8am vs 8pm).
          if (delta < 30 * 60 * 1000) continue;
          if (delta > 16 * 3600000) continue;
          if (!best || delta < best.delta) {
            best = { correctAutoOutIso, correctMs, delta };
          }
        }

        if (best && best.correctMs !== sweepDate.getTime()) {
          await window.supabaseClient
            .from('time_logs')
            .update({ created_at: best.correctAutoOutIso })
            .eq('id', sweepLog.id);
        }
      }
    } catch (e) {
      console.error('Failed to fix bad auto sweeps:', e);
    }
  }

  async function purgeOldChecklists() {
    try {
      const twoDaysAgo = new Date();
      twoDaysAgo.setDate(twoDaysAgo.getDate() - 2);
      // checklist_completions timestamps its rows with completed_at (there is
      // no created_at column) — filtering on created_at made every purge 400
      // and silently no-op, so old completions never got cleaned up.
      await window.supabaseClient
        .from('checklist_completions')
        .delete()
        .lt('completed_at', twoDaysAgo.toISOString());
    } catch (e) {
      console.error('Checklist purge failed:', e);
    }
  }

  setInterval(() => {
    performMidnightSweep();
    purgeOldChecklists();
  }, 3600000);
  performMidnightSweep();
  purgeOldChecklists();

  initTimesheetSigning();
  initMissedPunchRequest();

  // A remembered login is only a copy of the account as it was at sign-in.
  // Re-check it so someone removed or unapproved is signed out, and a new role
  // or pay type takes effect. If the server can't be reached, keep the login.
  let lastLoginCheck = 0;
  async function recheckSavedLogin() {
    const savedLogin = () => {
      try {
        return JSON.parse(localStorage.getItem('lcw_web_user') || 'null');
      } catch {
        return null;
      }
    };
    if (!navigator.onLine || Date.now() - lastLoginCheck < 5 * 60 * 1000) return;
    lastLoginCheck = Date.now();
    try {
      // A manager who signed in with a password has their own sign-in.
      const managerToken = state.currentManager?.token;
      if (managerToken && managerToken !== savedLogin()?.token && !(await fetchMe(managerToken))) {
        if (state.currentManager?.token === managerToken) {
          const { logoutManager } = await import('./manager.js');
          logoutManager();
          showToast('Manager sign-in expired. Please sign in again.', 'warning');
        }
      }

      const old = savedLogin();
      if (!old) return;
      // Remembered from before sign-ins were checked by the server.
      if (!old.token) {
        signOut();
        showToast('Please enter your PIN again. Sign-in was updated.', 'warning');
        return;
      }
      const fresh = await fetchMe(old.token);
      // Someone else signed in (or this person signed out) while we waited.
      if (savedLogin()?.token !== old.token) return;
      if (!fresh) {
        signOut();
        showToast('You have been signed out. Enter your PIN to sign in again.', 'warning');
        return;
      }
      const changed = ['name', 'role', 'is_salary', 'pay_rate', 'tax_status'].some(
        (k) => old[k] !== fresh[k],
      );
      if (!changed) return;
      localStorage.setItem('lcw_web_user', JSON.stringify(fresh));
      if (old.role !== fresh.role) {
        const { logoutManager, unlockManagerByPin } = await import('./manager.js');
        logoutManager();
        if (fresh.role && fresh.role !== 'Employee') unlockManagerByPin(fresh);
      }
      if (state.currentPortalEmployee?.id === fresh.id) state.currentPortalEmployee = fresh;
      showUserSession(fresh);
    } catch (e) {
      console.error('Could not re-check saved login:', e);
    }
  }
  setInterval(recheckSavedLogin, 3600000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') recheckSavedLogin();
  });

  // Auto-restore persistent session on page load
  (async () => {
    const saved = localStorage.getItem('lcw_web_user');
    if (saved) {
      try {
        const userData = JSON.parse(saved);
        showUserSession(userData);
        if (userData.role && userData.role !== 'Employee') {
          const { unlockManagerByPin } = await import('./manager.js');
          unlockManagerByPin(userData);
        }
        resetIdleTimeout();
        recheckSavedLogin();
      } catch {
        localStorage.removeItem('lcw_web_user');
      }
    }
  })();
}
