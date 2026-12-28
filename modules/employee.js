import {
  state,
  showToast,
  getStartOfWeek,
  getBiweeklyWeeks,
  calculateEstimatedTaxes,
  getPtoSummary,
  listDatesInclusive,
  toDateKey,
  ptoEarliestPlannedStart,
  ptoNoticeOk,
  closestYearDate,
  escHtml,
} from './utils.js';

// --- PTO standing on the employee dashboard ---
async function loadMyPto(userId) {
  const since = new Date(Date.now() - 370 * 86400000);
  const [hireRes, daysRes, adjRes] = await Promise.all([
    window.supabaseClient.from('users').select('hire_date').eq('id', userId).single(),
    window.supabaseClient
      .from('pto_days')
      .select('pto_date')
      .eq('user_id', userId)
      .gte('pto_date', toDateKey(since)),
    window.supabaseClient
      .from('pto_adjustments')
      .select('days, created_at')
      .eq('user_id', userId)
      .gte('created_at', since.toISOString()),
  ]);
  if (hireRes.error || daysRes.error || adjRes.error) return null; // PTO not set up yet
  return getPtoSummary({
    hireDate: hireRes.data ? hireRes.data.hire_date : null,
    ptoDates: (daysRes.data || []).map((r) => r.pto_date),
    adjustments: adjRes.data || [],
  });
}

const requestDays = (req) => listDatesInclusive(req.start_date, req.end_date).length;

function updateTimeoffPtoInfo() {
  const info = document.getElementById('timeoff-pto-info');
  const type = document.getElementById('timeoff-type')?.value;
  if (!info) return;
  const pto = state.portalPto;
  const reasonWrap = document.getElementById('timeoff-pto-reason-wrap');
  if (reasonWrap) reasonWrap.classList.toggle('hidden', type !== 'PTO' || !pto);
  if (type !== 'PTO' || !pto) {
    info.textContent = type === 'PTO' ? '' : 'Unpaid — does not use PTO days.';
    info.style.color = 'var(--text-muted)';
    return;
  }
  const ptoReason = document.getElementById('timeoff-pto-reason')?.value || 'Planned';
  const start = document.getElementById('timeoff-start')?.value;
  const end = document.getElementById('timeoff-end')?.value;
  const days = start && end ? listDatesInclusive(start, end).length : 0;
  const available = pto.left - (state.portalPtoPending || 0);
  let text = `${available} PTO day${available === 1 ? '' : 's'} available`;
  if (state.portalPtoPending) text += ` (${state.portalPtoPending} waiting on approval)`;
  if (days) text += ` · this request uses ${days}`;
  const tooSoon = ptoReason === 'Planned' && start && !ptoNoticeOk(ptoReason, start);
  if (ptoReason === 'Planned') text += ` · Planned PTO must start on or after ${fmtLongDate(ptoEarliestPlannedStart())}`;
  info.textContent = text;
  info.style.color = days > available || tooSoon ? 'var(--danger)' : 'var(--text-muted)';
}

const fmtLongDate = (d) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

// Decode + compress a camera photo into a small square avatar without ever
// holding the full-resolution bitmap in memory. Phone cameras produce
// multi-megapixel images; decoding those at full size (e.g. via `new Image()`)
// can exhaust memory and crash the whole PWA on kiosk/older devices. When the
// browser supports createImageBitmap resize options we decode straight to a
// tiny bitmap; otherwise we fall back to an Image element with full error
// handling so a bad/undecodable file rejects cleanly instead of hanging.
const AVATAR_SIZE = 150;

function drawSquareToDataURL(source, width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = AVATAR_SIZE;
  canvas.height = AVATAR_SIZE;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas not supported');
  const minDim = Math.min(width, height);
  const sx = (width - minDim) / 2;
  const sy = (height - minDim) / 2;
  ctx.drawImage(source, sx, sy, minDim, minDim, 0, 0, AVATAR_SIZE, AVATAR_SIZE);
  return canvas.toDataURL('image/jpeg', 0.6);
}

async function compressAvatar(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      // Cap the decode resolution: we only need a slightly-larger-than-target
      // square, so this keeps memory bounded regardless of the source size.
      const bitmap = await createImageBitmap(file, {
        resizeWidth: AVATAR_SIZE * 2,
        resizeHeight: AVATAR_SIZE * 2,
        resizeQuality: 'high',
      });
      try {
        return drawSquareToDataURL(bitmap, bitmap.width, bitmap.height);
      } finally {
        if (typeof bitmap.close === 'function') bitmap.close();
      }
    } catch (err) {
      // Fall through to the FileReader/Image path below.
    }
  }

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read image file'));
    reader.onload = (ev) => {
      const img = new Image();
      img.onerror = () => reject(new Error('Could not decode image'));
      img.onload = () => {
        try {
          resolve(drawSquareToDataURL(img, img.naturalWidth, img.naturalHeight));
        } catch (err) {
          reject(err);
        }
      };
      img.src = ev.target.result;
    };
    reader.readAsDataURL(file);
  });
}

export async function loadEmployeePortal(userId, name) {
  const employeePortalWelcome = document.getElementById('employee-portal-welcome');
  const empThisWeek = document.getElementById('emp-this-week');
  const empLastWeek = document.getElementById('emp-last-week');
  const empTimeoffBody = document.getElementById('emp-timeoff-body');

  if (employeePortalWelcome) employeePortalWelcome.textContent = `Welcome, ${name}`;

  // Load avatar if exists
  try {
    const { data: uData } = await window.supabaseClient
      .from('users')
      .select('avatar')
      .eq('id', userId)
      .single();
    const avatarImg = document.getElementById('emp-profile-avatar');
    const uploadIcon = document.getElementById('avatar-upload-icon');
    const subText = document.getElementById('employee-portal-welcome-sub');
    const fileInput = document.getElementById('avatar-upload-input');

    // Go back to the blank picture first, so the last person's photo never shows.
    if (avatarImg) {
      if (!avatarImg.dataset.blank) avatarImg.dataset.blank = avatarImg.src;
      else avatarImg.src = avatarImg.dataset.blank;
    }

    if (uData && uData.avatar && avatarImg) {
      avatarImg.src = uData.avatar;
      // Lock it!
      avatarImg.onclick = null;
      avatarImg.style.cursor = 'default';
      if (uploadIcon) uploadIcon.style.display = 'none';
      if (subText) subText.textContent = 'Profile picture saved.';
      if (fileInput) fileInput.disabled = true;
    } else {
      // Unlock if no avatar (e.g. testing)
      avatarImg.onclick = () => fileInput.click();
      avatarImg.style.cursor = 'pointer';
      if (uploadIcon) uploadIcon.style.display = 'flex';
      if (subText) subText.textContent = 'Tap to take a profile picture (One time only!)';
      if (fileInput) fileInput.disabled = false;
    }
  } catch (e) {}

  // Avatar upload listener
  const avatarInput = document.getElementById('avatar-upload-input');
  if (avatarInput && !avatarInput.dataset.bound) {
    avatarInput.dataset.bound = 'true';
    avatarInput.addEventListener('change', async (e) => {
      const input = e.target;
      const file = input.files && input.files[0];
      // Whoever's dashboard is open now, not whoever opened it first.
      const ownerId = state.currentPortalEmployee?.id;
      // Always clear the input so the same photo can be retaken and any
      // in-memory file reference is released.
      input.value = '';
      if (!file || !ownerId) return;

      if (!file.type || !file.type.startsWith('image/')) {
        showToast('Please choose an image.', 'error');
        return;
      }

      try {
        const base64Avatar = await compressAvatar(file);

        // Update UI
        const avatarImg = document.getElementById('emp-profile-avatar');
        if (avatarImg) avatarImg.src = base64Avatar;

        // Save to DB
        const { error } = await window.supabaseClient
          .from('users')
          .update({ avatar: base64Avatar })
          .eq('id', ownerId);
        if (error) throw error;
        showToast('Profile picture saved successfully!');

        // Lock it!
        if (avatarImg) {
          avatarImg.onclick = null;
          avatarImg.style.cursor = 'default';
        }
        const uploadIcon = document.getElementById('avatar-upload-icon');
        if (uploadIcon) uploadIcon.style.display = 'none';
        const subText = document.getElementById('employee-portal-welcome-sub');
        if (subText) subText.textContent = 'Profile picture saved.';
        const fileInput = document.getElementById('avatar-upload-input');
        if (fileInput) fileInput.disabled = true;
      } catch (err) {
        console.error('Avatar capture failed:', err);
        showToast('Could not process that photo. Please try again.', 'error');
      }
    });
  }

  try {
    const startOfWeek = getStartOfWeek().getTime();
    const startOfLastWeek = startOfWeek - 7 * 86400000;
    const { data: logsData, error } = await window.supabaseClient
      .from('time_logs')
      .select('id, user_id, action, created_at')
      .eq('user_id', userId)
      // Covers last week and the biweekly period; punches go back 2 years.
      .gte('created_at', new Date(startOfWeek - 21 * 86400000).toISOString())
      .order('created_at', { ascending: true });
    if (error) throw error;


    let currentStatus = 'OUT',
      lastIn = null,
      thisWeekMs = 0,
      lastWeekMs = 0;
    logsData.forEach((log) => {
      const time = new Date(log.created_at).getTime();
      if (log.action === 'IN' || log.action === 'END_LUNCH' || log.action === 'CLOCK_IN') {
        currentStatus = 'IN';
        lastIn = time;
      } else if (
        log.action === 'OUT' ||
        log.action === 'START_LUNCH' ||
        log.action === 'CLOCK_OUT'
      ) {
        if (currentStatus === 'IN' && lastIn) {
          const d = time - lastIn;
          if (lastIn >= startOfWeek) thisWeekMs += d;
          else if (lastIn >= startOfLastWeek && lastIn < startOfWeek) lastWeekMs += d;
          else if (time >= startOfWeek) thisWeekMs += time - startOfWeek;
        }
        currentStatus = log.action === 'START_LUNCH' ? 'LUNCH' : 'OUT';
        lastIn = null;
      }
    });

    if (currentStatus === 'IN' && lastIn) {
      const d = Date.now() - lastIn;
      if (lastIn >= startOfWeek) thisWeekMs += d;
      else if (lastIn >= startOfLastWeek) lastWeekMs += d;
      else thisWeekMs += Date.now() - startOfWeek;
    }

    if (empThisWeek) empThisWeek.textContent = (thisWeekMs / 3600000).toFixed(2);
    if (empLastWeek) empLastWeek.textContent = (lastWeekMs / 3600000).toFixed(2);

    // Pay calculation
    let isSalary = false,
      payRate = 0,
      taxStatus = 'Single';
    if (
      state.currentPortalEmployee &&
      state.currentPortalEmployee.id === userId &&
      'is_salary' in state.currentPortalEmployee &&
      'pay_rate' in state.currentPortalEmployee &&
      'tax_status' in state.currentPortalEmployee
    ) {
      isSalary = state.currentPortalEmployee.is_salary;
      payRate = state.currentPortalEmployee.pay_rate || 0;
      taxStatus = state.currentPortalEmployee.tax_status || 'Single';
    } else {
      try {
        const { data: uData } = await window.supabaseClient
          .from('users')
          .select('pay_rate, is_salary, tax_status')
          .eq('id', userId)
          .single();
        if (uData) {
          isSalary = uData.is_salary || false;
          payRate = uData.pay_rate || 0;
          taxStatus = uData.tax_status || 'Single';
        }
      } catch (e) {
        console.error('Error fetching employee pay rate', e);
      }
    }

    const { week1Start, week2Start } = getBiweeklyWeeks(new Date());
    const bw1 = week1Start.getTime(),
      bw2 = week2Start.getTime();
    const bwNext = bw2 + 7 * 86400000;

    let bwW1Ms = 0,
      bwW2Ms = 0,
      bwStatus = 'OUT',
      bwLastIn = null;
    logsData.forEach((log) => {
      const time = new Date(log.created_at).getTime();
      if (log.action === 'IN' || log.action === 'END_LUNCH' || log.action === 'CLOCK_IN') {
        bwStatus = 'IN';
        bwLastIn = time;
      } else if (
        log.action === 'OUT' ||
        log.action === 'START_LUNCH' ||
        log.action === 'CLOCK_OUT'
      ) {
        if (bwStatus === 'IN' && bwLastIn) {
          const d = time - bwLastIn;
          if (bwLastIn >= bw1 && bwLastIn < bw2) bwW1Ms += d;
          else if (bwLastIn >= bw2 && bwLastIn < bwNext) bwW2Ms += d;
        }
        bwStatus = 'OUT';
        bwLastIn = null;
      }
    });

    if (bwStatus === 'IN' && bwLastIn) {
      const d = Date.now() - bwLastIn;
      if (bwLastIn >= bw1 && bwLastIn < bw2) bwW1Ms += d;
      else if (bwLastIn >= bw2 && bwLastIn < bwNext) bwW2Ms += d;
    }

    const w1Hrs = bwW1Ms / 3600000,
      w2Hrs = bwW2Ms / 3600000;
    const regHrs = Math.min(40, w1Hrs) + Math.min(40, w2Hrs);
    const otHrs = Math.max(0, w1Hrs - 40) + Math.max(0, w2Hrs - 40);
    const regPay = regHrs * payRate;
    const otPay = otHrs * payRate * 1.5;
    const estPay = isSalary ? payRate : regPay + otPay;
    const estTaxes = calculateEstimatedTaxes(estPay, taxStatus, false, 26);
    const netPay = Math.max(0, estPay - estTaxes);

    const empEstPay = document.getElementById('emp-est-pay');
    if (empEstPay) {
      empEstPay.textContent = `$${netPay.toFixed(2)}`;
      const desc = document.getElementById('emp-est-pay-desc');
      if (desc) desc.textContent = isSalary ? 'Biweekly salary' : 'Biweekly payout (Net)';
    }

    const ids = {
      'breakdown-regular': `${regHrs.toFixed(2)} hrs`,
      'breakdown-overtime': `${otHrs.toFixed(2)} hrs`,
      'breakdown-gross': `$${estPay.toFixed(2)}`,
      'breakdown-taxes': `-$${estTaxes.toFixed(2)}`,
      'breakdown-net': `$${netPay.toFixed(2)}`,
    };
    Object.entries(ids).forEach(([id, val]) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val;
    });

    const empNextPayday = document.getElementById('emp-next-payday');
    if (empNextPayday) {
      // Cycle ends the second Tuesday (bw2 + 6 days); payday is the Friday after (bw2 + 9 days).
      const payday = new Date(bw2 + 9 * 86400000);
      empNextPayday.innerHTML = `Friday<br>${payday.toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: '2-digit' })}`;
    }

    // Time off requests
    // PTO left
    const pto = await loadMyPto(userId);
    state.portalPto = pto;
    const ptoCard = document.getElementById('emp-pto-card');
    if (ptoCard) ptoCard.classList.toggle('hidden', !pto);
    const ptoOption = document.querySelector('#timeoff-type option[value="PTO"]');
    if (ptoOption) ptoOption.disabled = !pto;
    const typeSelect = document.getElementById('timeoff-type');
    if (typeSelect && !pto) typeSelect.value = 'Time Off';
    if (pto) {
      const leftEl = document.getElementById('emp-pto-left');
      if (leftEl) {
        leftEl.textContent = String(pto.left);
        leftEl.style.color = pto.left <= 0 ? 'var(--danger)' : '#2980b9';
      }
      const nextEl = document.getElementById('emp-pto-next');
      if (nextEl && pto.nextGrant) {
        const d = pto.nextGrant.date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
        nextEl.textContent = pto.nextGrant.reset
          ? `Resets to ${pto.nextGrant.days} days on ${d}`
          : `+${pto.nextGrant.days} days on ${d}`;
      }
    }

    if (empTimeoffBody) {
      // select('*') so request_type comes along when the PTO migration is applied.
      const { data: timeoffs, error: toError } = await window.supabaseClient
        .from('time_off_requests')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false });
      state.portalPtoPending = (!toError && timeoffs ? timeoffs : [])
        .filter((r) => r.request_type === 'PTO' && String(r.status).toLowerCase() === 'pending')
        .reduce((sum, r) => sum + requestDays(r), 0);
      if (!toError && timeoffs) {
        empTimeoffBody.innerHTML = '';
        timeoffs.forEach((req) => {
          const colors = {
            Approved: 'var(--success)',
            Denied: 'var(--danger)',
            Pending: 'var(--warning)',
          };
          const tr = document.createElement('tr');
          const td1 = document.createElement('td');
          td1.textContent = `${req.start_date} to ${req.end_date}`;
          const td2 = document.createElement('td');
          td2.textContent = req.reason;
          const tdType = document.createElement('td');
          if (req.request_type === 'PTO') {
            const n = requestDays(req);
            const why = req.pto_reason && req.pto_reason !== 'Planned' ? ` · ${req.pto_reason}` : '';
            tdType.innerHTML = `<b class="pto-used">PTO</b>${why} · ${n} day${n === 1 ? '' : 's'}`;
          } else {
            tdType.textContent = 'Time Off';
          }
          const td3 = document.createElement('td');
          td3.style.cssText = `color:${colors[req.status] || 'var(--text-muted)'};font-weight:bold;`;
          td3.textContent = req.status;
          tr.appendChild(td1);
          tr.appendChild(tdType);
          tr.appendChild(td2);
          tr.appendChild(td3);
          empTimeoffBody.appendChild(tr);
        });
      }
    }

    // Checklists
    const empChecklistsContainer = document.getElementById('emp-checklists-container');
    if (empChecklistsContainer) {
      try {
        const { data: checklists, error: checkError } = await window.supabaseClient
          .from('checklists')
          .select('id, title, description, role_required, tasks')
          .order('created_at', { ascending: true });
        if (!checkError && checklists) {
          empChecklistsContainer.innerHTML = '';
          const myChecklists = checklists.filter((c) => c.role_required === 'Employee');
          if (myChecklists.length === 0) {
            empChecklistsContainer.innerHTML =
              '<p style="color:var(--text-muted);">No checklists assigned to you.</p>';
          } else {
            const { showChecklistExecution } = await import('./ops.js');
            myChecklists.forEach((list) => {
              const div = document.createElement('div');
              div.style.cssText =
                'background:var(--surface);padding:15px;border-radius:10px;border:1px solid var(--border);display:flex;justify-content:space-between;align-items:center;cursor:pointer;transition:transform 0.2s;';
              div.innerHTML = `<div style="text-align:left;"><strong style="color:var(--primary);display:block;">${escHtml(list.title)}</strong><span style="font-size:0.8rem;color:var(--text-muted);">${escHtml(list.description || 'No description')}</span></div><button class="btn-primary" style="padding:5px 15px;font-size:0.8rem;border-radius:6px;border:none;">Start</button>`;
              div.onmouseover = () => {
                div.style.transform = 'translateY(-2px)';
              };
              div.onmouseout = () => {
                div.style.transform = 'translateY(0)';
              };
              div.onclick = () => showChecklistExecution(list);
              empChecklistsContainer.appendChild(div);
            });
          }
        }
      } catch (e) {
        console.error('Error loading employee checklists', e);
      }
    }
  } catch (err) {
    showToast('Failed to load portal data.', 'error');
  }
}

export async function loadMySchedule() {
  if (!state.currentPortalEmployee) return;

  const empScheduleSection = document.getElementById('emp-schedule-section');
  const empScheduleContainer = document.getElementById('emp-schedule-container');
  const empScheduleWeek = document.getElementById('emp-schedule-week');
  const newScheduleAlert = document.getElementById('new-schedule-alert');

  try {
    const { data: schedules, error } = await window.supabaseClient
      .from('schedules')
      .select('id, content, created_at')
      .neq('status', 'pending')
      .order('created_at', { ascending: false })
      .limit(10);

    if (error || !schedules || schedules.length === 0) {
      if (empScheduleSection) empScheduleSection.classList.add('hidden');
      if (newScheduleAlert) newScheduleAlert.classList.add('hidden');
      return;
    }

    const latestSchedule = schedules[0];
    const now = new Date();
    let matchedSchedule = null;

    function parseWeekRange(weekRange) {
      if (!weekRange) return null;
      const parts = weekRange.split('-').map((p) => p.trim());
      if (parts.length < 2) return null;

      // Week ranges carry no year ("12/30 - 1/5"), so use the closest one.
      function parsePart(str) {
        const m = str.match(/(\d{1,2})\/(\d{1,2})/);
        if (m) return closestYearDate(Number(m[1]), Number(m[2]), now);
        const p = new Date(`${str}, ${now.getFullYear()}`);
        return isNaN(p.getTime()) ? null : p;
      }

      const start = parsePart(parts[0]);
      const end = parsePart(parts[1]);
      if (!start || !end) return null;
      start.setHours(0, 0, 0, 0);
      end.setHours(23, 59, 59, 999);
      return { startDate: start, endDate: end };
    }

    for (const sched of schedules) {
      try {
        const parsed = JSON.parse(sched.content);
        const range = parseWeekRange(parsed.weekRange);
        if (range && now >= range.startDate && now <= range.endDate) {
          matchedSchedule = sched;
          break;
        }
      } catch (e) {
        console.error('Error matching schedule range', e);
      }
    }

    if (!matchedSchedule) matchedSchedule = latestSchedule;

    const lastSeenId = localStorage.getItem('last_seen_schedule_id');
    if (newScheduleAlert)
      newScheduleAlert.classList.toggle('hidden', lastSeenId === latestSchedule.id);

    const parsed = JSON.parse(matchedSchedule.content);
    const myRow = parsed.rows.find(
      (r) =>
        (r.employee || '').trim().toLowerCase() ===
        state.currentPortalEmployee.name.trim().toLowerCase(),
    );

    if (!myRow) {
      if (empScheduleSection) empScheduleSection.classList.add('hidden');
      return;
    }

    if (empScheduleSection) empScheduleSection.classList.remove('hidden');
    if (empScheduleWeek)
      empScheduleWeek.textContent = `Schedule: ${parsed.weekRange || 'This Week'}`;

    if (empScheduleContainer) {
      empScheduleContainer.innerHTML = '';
      myRow.shifts.forEach((shift, idx) => {
        const dayName = parsed.headers[idx] || 'Day';
        const div = document.createElement('div');
        div.style.cssText =
          'background:var(--bg);padding:10px;border-radius:8px;border:1px solid var(--border);';
        div.innerHTML = `<div style="font-size:0.8rem;color:var(--text-muted);margin-bottom:5px;">${escHtml(dayName)}</div><div style="font-weight:700;font-size:0.9rem;">${escHtml(shift)}</div>`;
        empScheduleContainer.appendChild(div);
      });
    }

    const markSeen = () => {
      localStorage.setItem('last_seen_schedule_id', latestSchedule.id);
      if (newScheduleAlert) newScheduleAlert.classList.add('hidden');
    };

    if (newScheduleAlert) newScheduleAlert.onclick = markSeen;
  } catch (err) {
    console.error('Error loading my schedule', err);
    if (empScheduleSection) empScheduleSection.classList.add('hidden');
  }
}

export function init() {
  const btnEmployeeLogin = document.getElementById('btn-employee-login');
  const btnEmployeeLogout = document.getElementById('btn-employee-logout');
  const employeeAuth = document.getElementById('employee-auth');
  const employeeDashboard = document.getElementById('employee-dashboard');
  const btnShowRequestTimeoff = document.getElementById('btn-show-request-timeoff');
  const modalRequestTimeoff = document.getElementById('modal-request-timeoff');
  const btnCancelTimeoff = document.getElementById('btn-cancel-timeoff');
  const btnSubmitTimeoff = document.getElementById('btn-submit-timeoff');

  if (btnEmployeeLogin) {
    btnEmployeeLogin.addEventListener('click', async () => {
      const username = document.getElementById('employee-username-input')?.value.trim();
      const pin = document.getElementById('employee-pin-input')?.value;
      if (!username || !pin) {
        showToast('Please enter Name and PIN', 'error');
        return;
      }

      try {
        const { data: user, error } = await window.supabaseClient
          .from('users')
          .select('id, name, pay_rate, is_salary, tax_status')
          .eq('name', username)
          .eq('pin', pin)
          .single();
        if (error || !user) {
          showToast('Invalid Name or PIN', 'error');
          return;
        }

        state.currentPortalEmployee = user;
        const usernameEl = document.getElementById('employee-username-input');
        const pinEl = document.getElementById('employee-pin-input');
        if (usernameEl) usernameEl.value = '';
        if (pinEl) pinEl.value = '';
        if (employeeAuth) employeeAuth.classList.add('hidden');
        if (employeeDashboard) employeeDashboard.classList.remove('hidden');

        loadMySchedule();
        loadEmployeePortal(user.id, user.name);
      } catch (err) {
        showToast('Error logging in. Try again.', 'error');
      }
    });
  }

  if (btnEmployeeLogout) {
    btnEmployeeLogout.addEventListener('click', () => {
      state.currentPortalEmployee = null;
      if (employeeDashboard) employeeDashboard.classList.add('hidden');
      if (employeeAuth) employeeAuth.classList.remove('hidden');
      const usernameEl = document.getElementById('employee-username-input');
      const pinEl = document.getElementById('employee-pin-input');
      if (usernameEl) usernameEl.value = '';
      if (pinEl) pinEl.value = '';
    });
  }

  // Time off request
  if (btnShowRequestTimeoff) {
    btnShowRequestTimeoff.addEventListener('click', () => {
      updateTimeoffPtoInfo();
      if (modalRequestTimeoff) modalRequestTimeoff.classList.remove('hidden');
    });
    ['timeoff-type', 'timeoff-pto-reason', 'timeoff-start', 'timeoff-end'].forEach((id) =>
      document.getElementById(id)?.addEventListener('change', updateTimeoffPtoInfo),
    );
  }

  if (btnCancelTimeoff) {
    btnCancelTimeoff.addEventListener('click', () => {
      if (modalRequestTimeoff) modalRequestTimeoff.classList.add('hidden');
      ['timeoff-start', 'timeoff-end', 'timeoff-reason'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
    });
  }

  if (btnSubmitTimeoff) {
    btnSubmitTimeoff.addEventListener('click', async () => {
      if (!state.currentPortalEmployee) return;
      const start = document.getElementById('timeoff-start')?.value;
      const end = document.getElementById('timeoff-end')?.value;
      const reason = document.getElementById('timeoff-reason')?.value.trim();

      if (!start || !end || !reason) {
        showToast('Please fill in all fields', 'error');
        return;
      }
      if (new Date(end) < new Date(start)) {
        showToast('End date must be after start date', 'error');
        return;
      }
      const requestType = document.getElementById('timeoff-type')?.value || 'Time Off';
      const ptoReason = document.getElementById('timeoff-pto-reason')?.value || 'Planned';
      if (requestType === 'PTO' && !ptoNoticeOk(ptoReason, start)) {
        showToast(
          `Planned PTO must be asked for at least 2 weeks ahead — the earliest start is ${fmtLongDate(ptoEarliestPlannedStart())}. For a sick day or rain day, pick that under "PTO For"; otherwise request unpaid Time Off.`,
          'error',
        );
        return;
      }
      if (requestType === 'PTO') {
        const pto = state.portalPto;
        const days = listDatesInclusive(start, end).length;
        const available = pto ? pto.left - (state.portalPtoPending || 0) : 0;
        if (!pto || days > available) {
          showToast(
            `Not enough PTO: this request is ${days} day${days === 1 ? '' : 's'}, you have ${Math.max(0, available)} available. Request unpaid Time Off instead, or ask your manager.`,
            'error',
          );
          return;
        }
      }

      try {
        const { error } = await window.supabaseClient.from('time_off_requests').insert([
          {
            user_id: state.currentPortalEmployee.id,
            start_date: start,
            end_date: end,
            reason,
            status: 'Pending',
            // Only sent for PTO so unpaid requests still work before the PTO
            // migration (the column defaults to 'Time Off').
            ...(requestType === 'PTO' ? { request_type: 'PTO', pto_reason: ptoReason } : {}),
          },
        ]);
        if (error) throw error;
        showToast(requestType === 'PTO' ? 'PTO request submitted!' : 'Time off request submitted!');
        if (modalRequestTimeoff) modalRequestTimeoff.classList.add('hidden');
        ['timeoff-start', 'timeoff-end', 'timeoff-reason'].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.value = '';
        });
        loadEmployeePortal(state.currentPortalEmployee.id, state.currentPortalEmployee.name);
      } catch (err) {
        showToast('Failed to submit time off request.', 'error');
      }
    });
  }
}
