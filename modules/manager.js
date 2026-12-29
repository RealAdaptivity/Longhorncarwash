import {
  state,
  showToast,
  getStartOfWeek,
  getBiweeklyWeeks,
  formatNameLastFirst,
  calculateEstimatedTaxes,
  calculatePayWithOvertime,
  downloadCsv,
  SYSTEM_AUTO_SWEEP_LABEL,
  AUTO_SWEEP_CLEARED_ACTION,
  buildAutoSweepClearedRow,
  pickOpenInCreatedAtForSweepOut,
  confirmAppDialog,
  fetchAllRows,
  getPtoSummary,
  ptoNoticeDays,
  ptoNoticeOk,
  listDatesInclusive,
  ptoUsedLabel,
  parseLocalDate,
  toDateKey,
  escHtml,
  punchPurgeCutoff,
} from './utils.js';
import { callServer, endSession, loginWithPassword, loginWithPin } from './session.js';
import { fetchSettings } from './settings.js';

// Who to record on approvals and corrections. state.currentManager is the whole
// account record, not a name.
const managerName = () => state.currentManager?.name || 'Manager';

const ROLE_ACCESS = {
  Admin: {
    payroll: true,
    schedule: true,
    scheduleEdit: true,
    employee: true,
    ops: true,
    settings: true,
    dashboard: true,
    addEmployee: true,
  },
  Manager: {
    payroll: true,
    schedule: true,
    scheduleEdit: true,
    employee: true,
    ops: true,
    settings: true,
    dashboard: true,
    addEmployee: true,
  },
  'Site Manager': {
    payroll: false,
    schedule: true,
    scheduleEdit: true,
    employee: true,
    ops: true,
    settings: true,
    dashboard: true,
    addEmployee: true,
  },
  'Assistant Site Manager': {
    payroll: false,
    schedule: true,
    scheduleEdit: false,
    employee: true,
    ops: true,
    settings: true,
    dashboard: true,
    addEmployee: true,
  },
  Supervisor: {
    payroll: false,
    schedule: true,
    scheduleEdit: false,
    employee: true,
    ops: true,
    settings: true,
    dashboard: true,
    addEmployee: true,
  },
  Payroll: {
    payroll: true,
    schedule: false,
    scheduleEdit: false,
    employee: false,
    ops: false,
    settings: false,
    dashboard: true,
    addEmployee: false,
  },
};

// Modals defined inside #view-manager stay hidden if opened while another view
// (e.g. the timesheet view) is active, because their ancestor view is display:none.
// Relocating them to <body> lets them render on top regardless of the active view.
function ensureModalTopLevel(el) {
  if (el && el.parentElement !== document.body) document.body.appendChild(el);
}

// Show the manager-password field only when a leadership (non-Employee) role is selected
// in the employee-details editor.
function toggleEditEmployeePassword() {
  const roleEl = document.getElementById('edit-employee-role');
  const wrap = document.getElementById('edit-employee-password-wrap');
  if (!wrap) return;
  const isLeadership = !!(roleEl && roleEl.value && roleEl.value !== 'Employee');
  wrap.classList.toggle('hidden', !isLeadership);
}

function applyRolePermissions(role) {
  const p = ROLE_ACCESS[role] ?? {};
  const hide = (id) => document.getElementById(id)?.classList.add('hidden');
  const show = (id) => document.getElementById(id)?.classList.remove('hidden');

  if (p.payroll) show('nav-payroll');
  else hide('nav-payroll');
  if (p.schedule) show('nav-schedule');
  else hide('nav-schedule');
  if (p.employee) show('nav-employee');
  else hide('nav-employee');
  if (p.ops) show('nav-ops');
  else hide('nav-ops');
  if (p.settings) show('nav-settings');
  else hide('nav-settings');

  // Show/hide add-employee button inside the dashboard
  const btnShowCreateUser = document.getElementById('btn-show-create-user');
  if (btnShowCreateUser) {
    if (p.addEmployee) btnShowCreateUser.style.display = '';
    else btnShowCreateUser.style.display = 'none';
  }

  // Show/hide the Edit Employees card (details/role management)
  const btnShowEditEmployees = document.getElementById('btn-show-edit-employees');
  if (btnShowEditEmployees) btnShowEditEmployees.style.display = p.employee ? '' : 'none';

  // Show/hide the Payroll card — gated the same as the payroll nav tab
  const btnShowPayroll = document.getElementById('btn-show-payroll');
  if (btnShowPayroll) btnShowPayroll.style.display = p.payroll ? '' : 'none';

  // Schedule post/edit controls
  const btnShowPostSchedule = document.getElementById('btn-show-post-schedule');
  if (btnShowPostSchedule) {
    if (p.scheduleEdit) btnShowPostSchedule.classList.remove('hidden');
    else btnShowPostSchedule.classList.add('hidden');
  }
  const btnScheduleManagerLogin = document.getElementById('btn-schedule-manager-login');
  if (btnScheduleManagerLogin) btnScheduleManagerLogin.classList.add('hidden');

  if (role === 'Admin') show('manager-commission-settings');
  else hide('manager-commission-settings');
}

function resetRolePermissions() {
  // Restore all nav items to visible (pre-login state)
  ['nav-payroll', 'nav-schedule', 'nav-employee', 'nav-ops', 'nav-settings'].forEach((id) => {
    document.getElementById(id)?.classList.remove('hidden');
  });
  document.getElementById('btn-show-post-schedule')?.classList.add('hidden');
  document.getElementById('btn-schedule-manager-login')?.classList.remove('hidden');
  document.getElementById('manager-commission-settings')?.classList.add('hidden');
}

// --- Manager Authentication ---
export function completeManagerLogin(data) {
  state.managerLoggedIn = true;
  state.currentManager = data;
  state.currentManagerRole = data.role;

  applyRolePermissions(data.role);

  const p = ROLE_ACCESS[data.role] ?? {};

  if (state.pendingLoginTarget === 'payroll' && p.payroll) {
    const payrollAuth = document.getElementById('payroll-auth');
    const payrollDashboard = document.getElementById('payroll-dashboard');
    const payrollUsernameInput = document.getElementById('payroll-username-input');
    const payrollPasswordInput = document.getElementById('payroll-password-input');
    if (payrollAuth) payrollAuth.classList.add('hidden');
    if (payrollDashboard) payrollDashboard.classList.remove('hidden');
    if (payrollUsernameInput) payrollUsernameInput.value = '';
    if (payrollPasswordInput) payrollPasswordInput.value = '';
  } else {
    const managerAuth = document.getElementById('manager-auth');
    const managerDashboard = document.getElementById('manager-dashboard');
    const managerUsernameInput = document.getElementById('manager-username-input');
    const managerPasswordInput = document.getElementById('manager-password-input');
    if (managerAuth) managerAuth.classList.add('hidden');
    if (managerDashboard) managerDashboard.classList.remove('hidden');
    if (managerUsernameInput) managerUsernameInput.value = '';
    if (managerPasswordInput) managerPasswordInput.value = '';
  }
  document.getElementById('schedule-manager-auth')?.classList.add('hidden');
  if (document.getElementById('view-schedule')?.classList.contains('active')) {
    import('./schedule.js').then(({ loadSchedules }) => loadSchedules());
  }
  loadTimesheets();
}

// PIN-based role unlock — called from timeclock after a management-role PIN is entered
export function unlockManagerByPin(userData) {
  state.managerLoggedIn = true;
  state.currentManager = userData;
  state.currentManagerRole = userData.role;
  applyRolePermissions(userData.role);

  const managerAuth = document.getElementById('manager-auth');
  const managerDashboard = document.getElementById('manager-dashboard');
  if (managerAuth) managerAuth.classList.add('hidden');
  if (managerDashboard) managerDashboard.classList.remove('hidden');
}

export function logoutManager() {
  const token = state.currentManager?.token;
  if (token !== state.currentUser?.token) endSession(token);
  pendingTwoStep = null;
  state.managerLoggedIn = false;
  state.currentManager = null;
  state.currentManagerRole = null;

  resetRolePermissions();
  document.getElementById('post-schedule-section')?.classList.add('hidden');
  document.getElementById('schedule-manager-auth')?.classList.add('hidden');
  document.getElementById('manager-dashboard')?.classList.add('hidden');
  document.getElementById('manager-auth')?.classList.remove('hidden');
  document.getElementById('manager-username-input') &&
    (document.getElementById('manager-username-input').value = '');
  document.getElementById('manager-password-input') &&
    (document.getElementById('manager-password-input').value = '');
  document.getElementById('modal-create-user')?.classList.add('hidden');
}

// One path for the manager, payroll and schedule sign-in forms. If the account
// has 2-step on, asks for the code first; onSuccess runs once they're in.
let pendingTwoStep = null;
async function signInManager(username, password, onSuccess = () => {}) {
  const finish = (user) => {
    onSuccess();
    completeManagerLogin(user);
    fetchSettings();
  };
  const { user, needsCode, error } = await loginWithPassword(username, password);
  if (error) {
    showToast(error, 'error');
  } else if (needsCode) {
    pendingTwoStep = { username, password, finish };
    const modal2FA = document.getElementById('modal-2fa-verify');
    if (modal2FA) {
      ensureModalTopLevel(modal2FA);
      modal2FA.classList.remove('hidden');
    }
    const pinEl = document.getElementById('verify-2fa-pin');
    if (pinEl) {
      pinEl.value = '';
      pinEl.focus();
    }
  } else {
    finish(user);
  }
}

// --- Load Timesheets (main data fetch) ---
export async function loadTimesheets() {
  const timesheetGrid = document.getElementById('timesheet-grid');
  if (!timesheetGrid) return;
  timesheetGrid.innerHTML =
    '<p style="text-align:center;color:var(--text-muted);padding:20px;">Loading timesheets...</p>';

  try {
    const startOfWeek = getStartOfWeek().getTime();
    const startOfLastWeek = startOfWeek - 7 * 24 * 60 * 60 * 1000;
    const startOf2WeeksAgo = startOfWeek - 14 * 24 * 60 * 60 * 1000;
    const startOf3WeeksAgo = startOfWeek - 21 * 24 * 60 * 60 * 1000;
    const startOf4WeeksAgo = startOfWeek - 28 * 24 * 60 * 60 * 1000;

    // PTO from the last year+ (a PTO year starts at most a year ago, on the
    // hire anniversary or Jan 1) onward, including PTO already scheduled ahead.
    // PTO comes from later migrations, so these queries may fail on an older
    // database — PTO then simply doesn't show.
    const ptoSinceMs = Math.min(startOf4WeeksAgo, Date.now() - 370 * 24 * 60 * 60 * 1000);
    const ptoFrom = toDateKey(new Date(ptoSinceMs));
    const [usersRes, logsRes, salesRes, hireRes, ptoDaysRes, ptoAdjRes] = await Promise.all([
      window.supabaseClient
        .from('users')
        .select('id, name, payroll_name, pay_rate, is_salary, tax_status, role, is_approved, avatar, has_pending_pin, has_pending_password, removed_at'),
      fetchAllRows(() =>
        window.supabaseClient
          .from('time_logs')
          .select('id, user_id, action, created_at, edited_by_manager')
          // The oldest week shown, plus a week for a shift left open before it.
          .gte('created_at', new Date(startOf4WeeksAgo - 7 * 86400000).toISOString())
          .order('created_at', { ascending: true })
          .order('id', { ascending: true }),
      ),
      window.supabaseClient
        .from('sales')
        .select('employee_id, sale_type, item_description, created_at')
        .gte('created_at', new Date(startOf4WeeksAgo).toISOString()),
      window.supabaseClient.from('users').select('id, hire_date'),
      window.supabaseClient.from('pto_days').select('user_id, pto_date').gte('pto_date', ptoFrom),
      window.supabaseClient
        .from('pto_adjustments')
        .select('user_id, days, created_at')
        .gte('created_at', new Date(ptoSinceMs).toISOString()),
    ]);

    const usersData = usersRes.data;
    const logsData = logsRes.data;
    const salesData = salesRes.data;
    const usersError = usersRes.error;
    const logsError = logsRes.error;
    const salesError = salesRes.error;

    if (usersError || logsError || salesError) throw new Error('Failed to fetch timesheet/sales data');

    const { week1Start, week2Start } = getBiweeklyWeeks(new Date());
    const biweeklyW1 = week1Start.getTime();
    const biweeklyW2 = week2Start.getTime();
    const biweeklyNextW = biweeklyW2 + 7 * 24 * 60 * 60 * 1000;

    const fmt = (d) => `${d.getMonth() + 1}/${d.getDate()}`;
    const w1Range = `${fmt(week1Start)} - ${fmt(new Date(biweeklyW2 - 86400000))}`;
    const w2Range = `${fmt(week2Start)} - ${fmt(new Date(biweeklyNextW - 86400000))}`;

    const headerW1 = document.getElementById('biweekly-header-w1');
    const headerW2 = document.getElementById('biweekly-header-w2');
    if (headerW1) headerW1.textContent = `Week 1 (${w1Range}) (Hrs)`;
    if (headerW2) headerW2.textContent = `Week 2 (${w2Range}) (Hrs)`;

    state.employeeMap = {};
    usersData.forEach((u) => {
      state.employeeMap[u.id] = {
        id: u.id,
        name: u.name,
        payroll_name: u.payroll_name,
        pay_rate: u.pay_rate || 0,
        is_salary: u.is_salary || false,
        tax_status: u.tax_status || 'Single',
        avatar: u.avatar || null,
        role: u.role || 'Employee',
        removed_at: u.removed_at || null,
        weekMs: [0, 0, 0, 0, 0, 0, 0],
        lastWeekMs: 0,
        week2Ms: 0,
        week3Ms: 0,
        week4Ms: 0,
        biweeklyWeek1Ms: 0,
        biweeklyWeek2Ms: 0,
        commThisWeek: 0,
        commLastWeek: 0,
        commWeek2: 0,
        commWeek3: 0,
        commWeek4: 0,
        commBiweeklyWeek1: 0,
        commBiweeklyWeek2: 0,
        autoSweepWeek: 0,
        autoSweepBiweekly: 0,
        autoSweepMonth: 0,
        currentStatus: 'OUT',
        lastIn: null,
        hire_date: null,
        ptoDates: [],
        ptoAdjustments: [],
        pto: null, // getPtoSummary() result
        ptoWeekDays: [0, 0, 0, 0, 0, 0, 0],
        ptoLastWeek: 0,
        ptoWeek2: 0,
        ptoWeek3: 0,
        ptoWeek4: 0,
        ptoBiweekly: 0,
      };
    });

    // --- PTO: days left in each employee's PTO year, and PTO days per pay week ---
    if (!hireRes.error && hireRes.data) {
      hireRes.data.forEach((u) => {
        const emp = state.employeeMap[u.id];
        if (emp) emp.hire_date = u.hire_date || null;
      });
    }
    if (!ptoAdjRes.error && ptoAdjRes.data) {
      ptoAdjRes.data.forEach((a) => {
        const emp = state.employeeMap[a.user_id];
        if (emp) emp.ptoAdjustments.push(a);
      });
    }
    if (!ptoDaysRes.error && ptoDaysRes.data) {
      const endOfWeek = startOfWeek + 7 * 24 * 60 * 60 * 1000;
      ptoDaysRes.data.forEach((row) => {
        const emp = state.employeeMap[row.user_id];
        const date = parseLocalDate(row.pto_date);
        if (!emp || !date) return;
        emp.ptoDates.push(row.pto_date);
        const t = date.getTime();
        if (t >= startOfWeek && t < endOfWeek) emp.ptoWeekDays[(date.getDay() + 4) % 7] += 1;
        else if (t >= startOfLastWeek && t < startOfWeek) emp.ptoLastWeek += 1;
        else if (t >= startOf2WeeksAgo && t < startOfLastWeek) emp.ptoWeek2 += 1;
        else if (t >= startOf3WeeksAgo && t < startOf2WeeksAgo) emp.ptoWeek3 += 1;
        else if (t >= startOf4WeeksAgo && t < startOf3WeeksAgo) emp.ptoWeek4 += 1;

        if (t >= biweeklyW1 && t < biweeklyNextW) emp.ptoBiweekly += 1;
      });
    }
    // Only show PTO standing when the PTO tables exist.
    const ptoAvailable = !ptoDaysRes.error;
    Object.values(state.employeeMap).forEach((emp) => {
      emp.pto = ptoAvailable
        ? getPtoSummary({
            hireDate: emp.hire_date,
            ptoDates: emp.ptoDates,
            adjustments: emp.ptoAdjustments,
          })
        : null;
    });

    const getCommAmount = (sale) => {
      const desc = (sale.item_description || '').toLowerCase();
      const singleGood = state.comm_single_good !== undefined ? state.comm_single_good : 50;
      const singleBetter = state.comm_single_better !== undefined ? state.comm_single_better : 100;
      const singleBest = state.comm_single_best !== undefined ? state.comm_single_best : 150;
      const membershipGood = state.comm_membership_good !== undefined ? state.comm_membership_good : 200;
      const membershipBetter = state.comm_membership_better !== undefined ? state.comm_membership_better : 300;
      const membershipBest = state.comm_membership_best !== undefined ? state.comm_membership_best : 400;

      if (sale.sale_type === 'wash') {
        if (desc.includes('express')) return singleGood;
        if (desc.includes('deluxe')) return singleBetter;
        if (desc.includes('premium')) return singleBest;
        return singleGood; // fallback
      } else if (sale.sale_type === 'membership') {
        if (desc.includes('express')) return membershipGood;
        if (desc.includes('deluxe')) return membershipBetter;
        if (desc.includes('premium')) return membershipBest;
        return membershipGood; // fallback
      }
      return 0;
    };

    if (!salesError && salesData) {
      salesData.forEach((s) => {
        const emp = state.employeeMap[s.employee_id];
        if (!emp) return;

        const t = new Date(s.created_at).getTime();
        const amt = getCommAmount(s) / 100; // in dollars

        if (t >= startOfWeek) {
          emp.commThisWeek += amt;
        } else if (t >= startOfLastWeek) {
          emp.commLastWeek += amt;
        } else if (t >= startOf2WeeksAgo) {
          emp.commWeek2 += amt;
        } else if (t >= startOf3WeeksAgo) {
          emp.commWeek3 += amt;
        } else if (t >= startOf4WeeksAgo) {
          emp.commWeek4 += amt;
        }

        if (t >= biweeklyW1 && t < biweeklyW2) {
          emp.commBiweeklyWeek1 += amt;
        } else if (t >= biweeklyW2 && t < biweeklyNextW) {
          emp.commBiweeklyWeek2 += amt;
        }
      });
    }

    // Delete punches past the record-keeping period, in the background.
    const purgeBefore = punchPurgeCutoff(logsData.at(-1)?.created_at);
    if (purgeBefore) {
      window.supabaseClient
        .from('time_logs')
        .delete()
        .lt('created_at', purgeBefore.toISOString())
        .then(({ error }) => {
          if (error) console.error('Purge error', error);
        });
    }

    logsData.forEach((log) => {
      const emp = state.employeeMap[log.user_id];
      if (!emp) return;
      const time = new Date(log.created_at).getTime();
      const isAutoSweepOut =
        (log.action === 'OUT' || log.action === 'CLOCK_OUT') &&
        log.edited_by_manager === SYSTEM_AUTO_SWEEP_LABEL;
      if (isAutoSweepOut) {
        if (time >= startOfWeek) emp.autoSweepWeek += 1;
        if (time >= biweeklyW1 && time < biweeklyNextW) emp.autoSweepBiweekly += 1;
        if (time >= startOf4WeeksAgo) emp.autoSweepMonth += 1;
      }

      if (log.action === 'IN' || log.action === 'END_LUNCH' || log.action === 'CLOCK_IN') {
        emp.currentStatus = 'IN';
        emp.lastIn = time;
      } else if (
        log.action === 'OUT' ||
        log.action === 'START_LUNCH' ||
        log.action === 'CLOCK_OUT'
      ) {
        if (emp.currentStatus === 'IN' && emp.lastIn) {
          const d = time - emp.lastIn;
          if (emp.lastIn >= startOfWeek) {
            emp.weekMs[(new Date(emp.lastIn).getDay() + 4) % 7] += d;
          } else if (emp.lastIn >= startOfLastWeek) {
            emp.lastWeekMs += d;
          } else if (emp.lastIn >= startOf2WeeksAgo) {
            emp.week2Ms += d;
          } else if (emp.lastIn >= startOf3WeeksAgo) {
            emp.week3Ms += d;
          } else if (emp.lastIn >= startOf4WeeksAgo) {
            emp.week4Ms += d;
          } else if (time >= startOfWeek) {
            emp.weekMs[0] += time - startOfWeek;
          }
          if (emp.lastIn >= biweeklyW1 && emp.lastIn < biweeklyW2) emp.biweeklyWeek1Ms += d;
          else if (emp.lastIn >= biweeklyW2 && emp.lastIn < biweeklyNextW) emp.biweeklyWeek2Ms += d;
        }
        emp.currentStatus = log.action === 'START_LUNCH' ? 'LUNCH' : 'OUT';
        emp.lastIn = null;
      }
    });

    const timesheetGrid = document.getElementById('timesheet-grid');
    const biweeklyHistoryBody = document.getElementById('biweekly-history-body-payroll');
    const monthlyArchiveBody = document.getElementById('monthly-archive-body-payroll');

    if (timesheetGrid) timesheetGrid.innerHTML = '';
    if (biweeklyHistoryBody) biweeklyHistoryBody.innerHTML = '';
    if (monthlyArchiveBody) monthlyArchiveBody.innerHTML = '';

    // Structured rows for CSV export (decoupled from DOM layout)
    state.weeklyTimesheetRows = [];
    state.biweeklyPayrollRows = [];
    state.monthlyPayrollRows = [];

    let overtimeCount = 0;
    let pendingCount = 0;

    Object.values(state.employeeMap).forEach((emp) => {
      if (emp.currentStatus === 'IN' && emp.lastIn) {
        const activeMs = Date.now() - emp.lastIn;
        if (emp.lastIn >= startOfWeek) {
          emp.weekMs[(new Date(emp.lastIn).getDay() + 4) % 7] += activeMs;
        } else if (emp.lastIn >= startOfLastWeek) {
          emp.lastWeekMs += activeMs;
        } else if (emp.lastIn >= startOf2WeeksAgo) {
          emp.week2Ms += activeMs;
        } else if (emp.lastIn >= startOf3WeeksAgo) {
          emp.week3Ms += activeMs;
        } else if (emp.lastIn >= startOf4WeeksAgo) {
          emp.week4Ms += activeMs;
        } else {
          emp.weekMs[0] += Date.now() - startOfWeek;
        }
        if (emp.lastIn >= biweeklyW1 && emp.lastIn < biweeklyW2) emp.biweeklyWeek1Ms += activeMs;
        else if (emp.lastIn >= biweeklyW2 && emp.lastIn < biweeklyNextW)
          emp.biweeklyWeek2Ms += activeMs;
      }

      const totalWeekMs = emp.weekMs.reduce((s, v) => s + v, 0);
      // A removed employee stays on payroll only while it covers time they worked
      // or PTO they took.
      if (
        emp.removed_at &&
        !(
          totalWeekMs +
          emp.lastWeekMs +
          emp.week2Ms +
          emp.week3Ms +
          emp.week4Ms +
          emp.biweeklyWeek1Ms +
          emp.biweeklyWeek2Ms +
          emp.ptoWeekDays.reduce((s, v) => s + v, 0) +
          emp.ptoLastWeek +
          emp.ptoWeek2 +
          emp.ptoWeek3 +
          emp.ptoWeek4 +
          emp.ptoBiweekly
        )
      )
        return;
      const totalWeekHrsVal = totalWeekMs / 3600000;
      const totalWeekHrs = totalWeekHrsVal.toFixed(2);
      const totalLastWeekHrs = (emp.lastWeekMs / 3600000).toFixed(2);

      let totalColor = 'var(--primary)';
      if (totalWeekHrsVal >= 40) {
        totalColor = 'var(--danger)';
        overtimeCount++;
      } else if (totalWeekHrsVal >= 36) {
        totalColor = 'var(--warning)';
        overtimeCount++;
      }

      const statusColors = { IN: 'var(--success)', LUNCH: 'var(--warning)', OUT: 'var(--danger)' };
      const statusColor = statusColors[emp.currentStatus] || 'var(--danger)';
      const displayName = emp.payroll_name || emp.name;
      const safeName = escHtml(displayName);

      const ptoWeekDays = emp.ptoWeekDays.reduce((s, v) => s + v, 0);
      const weeklyPayVal = calculatePayWithOvertime([totalWeekHrsVal], emp.pay_rate);
      const estWeeklyPay = (emp.is_salary ? (emp.pay_rate / 2 + emp.commThisWeek) : (weeklyPayVal + emp.commThisWeek)).toFixed(2);
      const rateText = emp.is_salary
        ? `$${emp.pay_rate.toFixed(2)} (Salary)`
        : `$${emp.pay_rate.toFixed(2)}/hr`;
      const dayLetters = ['W', 'T', 'F', 'S', 'S', 'M', 'T'];
      const dayNames = ['Wed', 'Thu', 'Fri', 'Sat', 'Sun', 'Mon', 'Tue'];
      const weekStrip = emp.weekMs
        .map((ms, i) => {
          const h = ms / 3600000;
          const pto = emp.ptoWeekDays[i] > 0;
          const title = pto ? `${dayNames[i]} — PTO` : dayNames[i];
          const ptoTag = pto ? `<span class="dpto">PTO</span>` : '';
          return `<div class="ts-day${h > 0 ? ' on' : ''}${pto ? ' pto' : ''}"><span class="dl">${dayLetters[i]}</span><span class="dv${h > 0 ? '' : ' zero'}" title="${title}">${h > 0 ? h.toFixed(1) : '–'}</span>${ptoTag}</div>`;
        })
        .join('');
      const otTag = totalWeekHrsVal >= 40 ? ' <span class="ts-ot">OT</span>' : '';
      const tsAvatar =
        emp.avatar ||
        "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%23bbb'><path d='M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z'/></svg>";

      if (timesheetGrid) {
        const card = document.createElement('div');
        card.className = 'ts-card';
        card.dataset.id = emp.id;
        card.dataset.isSalary = emp.is_salary;
        card.dataset.payRate = emp.pay_rate;
        card.innerHTML = `
          <div class="ts-card-head">
            <div class="ts-who">
              <img class="avatar-circle" src="${escHtml(tsAvatar)}" alt="" />
              <span class="ts-name">${safeName}</span>
            </div>
            <span class="ts-pill" style="color:${statusColor};border-color:${statusColor};">${emp.removed_at ? 'REMOVED' : emp.currentStatus}</span>
          </div>
          <div class="ts-week">${weekStrip}</div>
          <div class="ts-summary">
            <div class="ts-stat"><span class="ts-big" style="color:${totalColor};">${totalWeekHrs}${otTag}</span><span class="ts-unit">Total hrs</span></div>
            <div class="ts-stat right"><span class="ts-big money">$${estWeeklyPay}${emp.is_salary ? ' <span class="ts-fixed">(Fixed)</span>' : ''}</span><span class="ts-unit">Est. pay</span></div>
          </div>
          <div class="ts-meta"><span>${rateText}</span><span>Comm: <b>$${emp.commThisWeek.toFixed(2)}</b></span><span>Last week <b>${totalLastWeekHrs}</b></span></div>
          <div class="ts-meta ts-pto"><span>${ptoWeekDays > 0 ? `<b class="pto-used">${ptoUsedLabel(ptoWeekDays)}</b>` : 'No PTO this wk'}</span><span>PTO left <b class="${emp.pto && emp.pto.left <= 0 ? 'neg' : ''}">${emp.pto ? `${emp.pto.left} day${emp.pto.left === 1 ? '' : 's'}` : '—'}</b></span></div>
          <button class="btn-primary btn-manage-logs ts-manage" data-id="${emp.id}" data-name="${safeName}">Manage</button>
        `;
        timesheetGrid.appendChild(card);
      }

      state.weeklyTimesheetRows.push({
        name: displayName,
        status: emp.currentStatus,
        days: emp.weekMs.map((ms) => ms / 3600000),
        total: totalWeekHrsVal,
        rateText,
        commission: emp.commThisWeek,
        estGross: parseFloat(estWeeklyPay) || 0,
        taxStatus: emp.tax_status || 'Single',
        isSalary: !!emp.is_salary,
        lastWeek: parseFloat(totalLastWeekHrs) || 0,
        autoSweepCount: emp.autoSweepWeek || 0,
        ptoDays: ptoWeekDays,
        ptoByDay: emp.ptoWeekDays.slice(),
      });

      if (biweeklyHistoryBody) {
        const w1Hrs = (emp.biweeklyWeek1Ms / 3600000).toFixed(2);
        const w2Hrs = (emp.biweeklyWeek2Ms / 3600000).toFixed(2);
        const biweeklyTotal = (Number(w1Hrs) + Number(w2Hrs)).toFixed(2);
        const biweeklyComm = emp.commBiweeklyWeek1 + emp.commBiweeklyWeek2;
        const biweeklyPay = (emp.is_salary
          ? emp.pay_rate + biweeklyComm
          : calculatePayWithOvertime([Number(w1Hrs), Number(w2Hrs)], emp.pay_rate) + biweeklyComm).toFixed(2);
        const trB = document.createElement('tr');
        trB.dataset.id = emp.id;
        trB.dataset.isSalary = emp.is_salary;
        trB.dataset.payRate = emp.pay_rate;
        trB.dataset.autoSweepCount = String(emp.autoSweepBiweekly || 0);
        trB.innerHTML = `
          <td>${safeName}</td>
          <td>${w1Hrs}</td><td>${w2Hrs}</td>
          <td style="font-weight:bold;color:var(--primary);">${biweeklyTotal}</td>
          <td>${emp.ptoBiweekly > 0 ? `<b class="pto-used">${ptoUsedLabel(emp.ptoBiweekly)}</b>` : '—'}</td>
          <td style="${emp.pto && emp.pto.left <= 0 ? 'color:var(--danger);' : ''}">${emp.pto ? emp.pto.left : '—'}</td>
          <td style="font-weight:bold;color:var(--primary);">$${biweeklyComm.toFixed(2)}</td>
          <td style="font-weight:bold;color:var(--success);">$${biweeklyPay}${emp.is_salary ? ' <span style="font-size:0.7rem;color:var(--text-muted)">(Fixed)</span>' : ''}</td>
          <td><button class="btn-primary btn-manage-logs" data-id="${emp.id}" data-name="${safeName}" style="padding:5px 10px;font-size:0.8rem;cursor:pointer;border-radius:4px;border:none;">Manage</button></td>
        `;
        biweeklyHistoryBody.appendChild(trB);
        state.biweeklyPayrollRows.push({
          id: emp.id,
          name: displayName,
          w1: Number(w1Hrs),
          w2: Number(w2Hrs),
          total: Number(biweeklyTotal),
          ptoDays: emp.ptoBiweekly,
          commission: biweeklyComm,
          isSalary: !!emp.is_salary,
          payRate: emp.pay_rate,
          estGross: parseFloat(biweeklyPay) || 0,
          taxStatus: emp.tax_status || 'Single',
          autoSweepCount: emp.autoSweepBiweekly || 0,
        });
      }

      if (monthlyArchiveBody) {
        const w2h = (emp.week2Ms / 3600000).toFixed(2);
        const w3h = (emp.week3Ms / 3600000).toFixed(2);
        const w4h = (emp.week4Ms / 3600000).toFixed(2);
        const monthlyTotal = (
          Number(totalWeekHrs) +
          Number(totalLastWeekHrs) +
          Number(w2h) +
          Number(w3h) +
          Number(w4h)
        ).toFixed(2);
        const monthlyComm = emp.commThisWeek + emp.commLastWeek + emp.commWeek2 + emp.commWeek3 + emp.commWeek4;
        const monthlyPtoDays =
          ptoWeekDays + emp.ptoLastWeek + emp.ptoWeek2 + emp.ptoWeek3 + emp.ptoWeek4;
        const monthlyPay = (emp.is_salary
          ? emp.pay_rate + monthlyComm
          : calculatePayWithOvertime(
              [
                Number(totalWeekHrs),
                Number(totalLastWeekHrs),
                Number(w2h),
                Number(w3h),
                Number(w4h),
              ],
              emp.pay_rate,
            ) + monthlyComm).toFixed(2);
        const trM = document.createElement('tr');
        trM.dataset.id = emp.id;
        trM.dataset.isSalary = emp.is_salary;
        trM.dataset.payRate = emp.pay_rate;
        trM.dataset.autoSweepCount = String(emp.autoSweepMonth || 0);
        trM.innerHTML = `
          <td>${safeName}</td>
          <td>${w4h}</td><td>${w3h}</td><td>${w2h}</td><td>${totalLastWeekHrs}</td><td>${totalWeekHrs}</td>
          <td style="font-weight:bold;color:var(--primary);">${monthlyTotal}</td>
          <td>${monthlyPtoDays > 0 ? `<b class="pto-used">${ptoUsedLabel(monthlyPtoDays)}</b>` : '—'}</td>
          <td style="font-weight:bold;color:var(--primary);">$${monthlyComm.toFixed(2)}</td>
          <td style="font-weight:bold;color:var(--success);">$${monthlyPay}${emp.is_salary ? ' <span style="font-size:0.7rem;color:var(--text-muted)">(Fixed)</span>' : ''}</td>
          <td><button class="btn-primary btn-manage-logs" data-id="${emp.id}" data-name="${safeName}" style="padding:5px 10px;font-size:0.8rem;cursor:pointer;border-radius:4px;border:none;">Manage</button></td>
        `;
        monthlyArchiveBody.appendChild(trM);
        state.monthlyPayrollRows.push({
          id: emp.id,
          name: displayName,
          weeks: [Number(w4h), Number(w3h), Number(w2h), Number(totalLastWeekHrs), Number(totalWeekHrs)],
          total: Number(monthlyTotal),
          ptoDays: monthlyPtoDays,
          commission: monthlyComm,
          isSalary: !!emp.is_salary,
          payRate: emp.pay_rate,
          estGross: parseFloat(monthlyPay) || 0,
          taxStatus: emp.tax_status || 'Single',
          autoSweepCount: emp.autoSweepMonth || 0,
        });
      }
    });

    // Overtime badge
    const otBadge = document.getElementById('overtime-badge');
    if (otBadge) {
      otBadge.textContent = overtimeCount;
      otBadge.classList.toggle('hidden', overtimeCount === 0);
    }

    // Pending approvals
    const pendingPinsBody = document.getElementById('pending-pins-body');
    const pendingPinsSection = document.getElementById('pending-pins-section');
    if (pendingPinsBody) {
      pendingPinsBody.innerHTML = '';
      let hasPending = false;

      usersData.forEach((u) => {
        // Payroll can't manage accounts, so the server would refuse these.
        if (state.currentManagerRole === 'Payroll') return;
        if (u.is_approved === false && !u.removed_at) {
          hasPending = true;
          pendingCount++;
          const tr = document.createElement('tr');
          const avatarUrl =
            u.avatar ||
            "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%23ccc'><path d='M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z'/></svg>";
          tr.innerHTML = `
            <td style="font-weight: bold; display: flex; align-items: center; justify-content: flex-start; gap: 10px;">
              <img src="${escHtml(avatarUrl)}" class="avatar-circle" />
              ${escHtml(u.name)}
            </td>
            <td>New Registration</td>
            <td>Role: ${escHtml(u.role)}</td>
            <td>
              <button class="btn btn-success btn-sm btn-approve-account" data-id="${u.id}">Approve</button>
              <button class="btn btn-danger btn-sm btn-reject-account" data-id="${u.id}">Reject</button>
            </td>
          `;
          pendingPinsBody.appendChild(tr);
        }
        if (u.has_pending_pin) {
          hasPending = true;
          pendingCount++;
          const tr = document.createElement('tr');
          const avatarUrl =
            u.avatar ||
            "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%23ccc'><path d='M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z'/></svg>";
          tr.innerHTML = `
            <td style="font-weight: bold; display: flex; align-items: center; justify-content: flex-start; gap: 10px;">
              <img src="${escHtml(avatarUrl)}" class="avatar-circle" />
              ${escHtml(u.name)}
            </td>
            <td>PIN Change</td>
            <td>New PIN requested</td>
            <td>
              <button class="btn btn-success btn-sm btn-approve-pin" data-id="${u.id}">Approve</button>
              <button class="btn btn-danger btn-sm btn-reject-pin" data-id="${u.id}">Reject</button>
            </td>
          `;
          pendingPinsBody.appendChild(tr);
        }
        if (u.has_pending_password) {
          hasPending = true;
          pendingCount++;
          const tr = document.createElement('tr');
          const avatarUrl =
            u.avatar ||
            "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%23ccc'><path d='M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z'/></svg>";
          tr.innerHTML = `
            <td style="font-weight: bold; display: flex; align-items: center; justify-content: flex-start; gap: 10px;">
              <img src="${escHtml(avatarUrl)}" class="avatar-circle" />
              ${escHtml(u.name)}
            </td>
            <td>Password Reset</td>
            <td>New Password requested</td>
            <td>
              <button class="btn btn-success btn-sm btn-approve-pwd" data-id="${u.id}">Approve</button>
              <button class="btn btn-danger btn-sm btn-reject-pwd" data-id="${u.id}">Reject</button>
            </td>
          `;
          pendingPinsBody.appendChild(tr);
        }
      });
      if (pendingPinsSection) pendingPinsSection.classList.toggle('hidden', !hasPending);
    }

    // Time off requests
    // select('*') so request_type comes along when the PTO migration is applied.
    const { data: timeoffData, error: timeoffError } = await window.supabaseClient
      .from('time_off_requests')
      .select('*')
      .eq('status', 'Pending');
    const managerTimeoffBody = document.getElementById('manager-timeoff-body');
    const pendingTimeoffSection = document.getElementById('pending-timeoff-section');
    if (managerTimeoffBody) {
      managerTimeoffBody.innerHTML = '';
      if (!timeoffError && timeoffData && timeoffData.length > 0) {
        if (pendingTimeoffSection) pendingTimeoffSection.classList.remove('hidden');
        timeoffData.forEach((req) => {
          pendingCount++;
          const emp = state.employeeMap[req.user_id];
          const empName = emp ? emp.name : 'Unknown';
          const avatarUrl =
            (emp && emp.avatar) ||
            "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%23ccc'><path d='M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z'/></svg>";
          const isPto = req.request_type === 'PTO';
          const days = listDatesInclusive(req.start_date, req.end_date).length;
          const left = emp && emp.pto ? emp.pto.left : null;
          // Planned PTO needs 2 weeks' notice; sick and rain days don't.
          const ptoReason = req.pto_reason || 'Planned';
          const requestedOn = req.created_at ? new Date(req.created_at) : new Date();
          const noticeDays = ptoNoticeDays(req.start_date, requestedOn);
          const lateNotice = isPto && !ptoNoticeOk(ptoReason, req.start_date, requestedOn);
          const ptoCell = isPto
            ? `<b class="pto-used">PTO</b>${ptoReason !== 'Planned' ? ` · ${escHtml(ptoReason)}` : ''} · ${days} day${days === 1 ? '' : 's'}${
                left === null
                  ? ''
                  : `<div style="font-size:0.75rem;color:${days > left ? 'var(--danger)' : 'var(--text-muted)'};">${left} left</div>`
              }${
                lateNotice
                  ? `<div style="font-size:0.75rem;color:var(--danger);">Only ${Math.max(0, noticeDays)} day${noticeDays === 1 ? '' : 's'} notice (needs 14)</div>`
                  : ''
              }`
            : 'Time Off';
          const safeReason = String(req.reason || 'No reason provided')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
          const tr = document.createElement('tr');
          tr.innerHTML = `
            <td style="font-weight: bold; display: flex; align-items: center; justify-content: flex-start; gap: 10px;">
              <img src="${escHtml(avatarUrl)}" class="avatar-circle" />
              ${escHtml(empName)}
            </td>
            <td>${req.start_date} to ${req.end_date}</td>
            <td>${ptoCell}</td>
            <td>${safeReason}</td>
            <td>
              <button class="btn btn-success btn-sm btn-approve-timeoff" data-id="${req.id}"
                data-pto-days="${isPto ? days : 0}" data-pto-left="${emp && emp.pto ? emp.pto.left : ''}"
                data-late-notice="${lateNotice ? Math.max(0, noticeDays) : ''}"
                data-name="${escHtml(empName)}">Approve</button>
              <button class="btn btn-danger btn-sm btn-deny-timeoff" data-id="${req.id}">Deny</button>
            </td>
          `;
          managerTimeoffBody.appendChild(tr);
        });
      } else {
        if (pendingTimeoffSection) pendingTimeoffSection.classList.add('hidden');
      }
    }

    // Early clock-in requests (today only)
    const todayLocal = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
    const { data: earlyRequests } = await window.supabaseClient
      .from('early_clockin_approvals')
      .select('id, employee_name, shift_start, requested_at')
      .eq('status', 'pending')
      .eq('shift_date', todayLocal);
    const earlyBody = document.getElementById('early-clockin-body');
    const earlySection = document.getElementById('pending-early-clockin-section');
    if (earlyBody) {
      earlyBody.innerHTML = '';
      if (earlyRequests && earlyRequests.length > 0) {
        earlyRequests.forEach((req) => {
          pendingCount++;
          const requestedAt = new Date(req.requested_at).toLocaleTimeString('en-US', {
            hour: 'numeric',
            minute: '2-digit',
            timeZone: 'America/Chicago',
          });
          const emp = Object.values(state.employeeMap).find((e) => e.name === req.employee_name);
          const avatarUrl =
            (emp && emp.avatar) ||
            "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%23ccc'><path d='M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z'/></svg>";
          const tr = document.createElement('tr');
          tr.innerHTML = `
            <td style="font-weight: bold; display: flex; align-items: center; justify-content: flex-start; gap: 10px;">
              <img src="${escHtml(avatarUrl)}" class="avatar-circle" />
              ${escHtml(req.employee_name)}
            </td>
            <td>${escHtml(req.shift_start)}</td>
            <td>${requestedAt}</td>
            <td>
              <button class="btn btn-success btn-sm btn-approve-early" data-id="${req.id}">Approve</button>
              <button class="btn btn-danger btn-sm btn-deny-early" data-id="${req.id}">Deny</button>
            </td>
          `;
          earlyBody.appendChild(tr);
        });
        if (earlySection) earlySection.classList.remove('hidden');
      } else {
        if (earlySection) earlySection.classList.add('hidden');
      }
    }

    // Missed-punch requests
    const { data: missedRequests } = await window.supabaseClient
      .from('missed_punch_requests')
      .select('id, user_id, employee_name, action, punch_at, reason, requested_at')
      .eq('status', 'pending')
      .order('requested_at', { ascending: true });
    const missedBody = document.getElementById('missed-punch-body');
    const missedSection = document.getElementById('pending-missed-punch-section');
    const actionLabels = {
      IN: 'Clock In',
      OUT: 'Clock Out',
      START_LUNCH: 'Start Lunch',
      END_LUNCH: 'End Lunch',
    };
    if (missedBody) {
      missedBody.innerHTML = '';
      if (missedRequests && missedRequests.length > 0) {
        missedRequests.forEach((req) => {
          pendingCount++;
          const punchTime = new Date(req.punch_at).toLocaleString('en-US', {
            weekday: 'short',
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
            timeZone: 'America/Chicago',
          });
          const emp = Object.values(state.employeeMap).find((e) => e.name === req.employee_name);
          const avatarUrl =
            (emp && emp.avatar) ||
            "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%23ccc'><path d='M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z'/></svg>";
          const reasonText = req.reason
            ? String(req.reason).replace(/</g, '&lt;').replace(/>/g, '&gt;')
            : '<span style="color: var(--text-muted);">—</span>';
          const tr = document.createElement('tr');
          tr.innerHTML = `
            <td style="font-weight: bold; display: flex; align-items: center; justify-content: flex-start; gap: 10px;">
              <img src="${escHtml(avatarUrl)}" class="avatar-circle" />
              ${escHtml(req.employee_name)}
            </td>
            <td>${escHtml(actionLabels[req.action] || req.action)}</td>
            <td>${punchTime}</td>
            <td style="max-width: 220px;">${reasonText}</td>
            <td>
              <button class="btn btn-success btn-sm btn-approve-missed" data-id="${req.id}"
                data-user="${req.user_id}" data-action="${escHtml(req.action)}" data-time="${req.punch_at}">Approve</button>
              <button class="btn btn-danger btn-sm btn-deny-missed" data-id="${req.id}">Deny</button>
            </td>
          `;
          missedBody.appendChild(tr);
        });
        if (missedSection) missedSection.classList.remove('hidden');
      } else {
        if (missedSection) missedSection.classList.add('hidden');
      }
    }

    // Shift swap requests
    const { data: swapData } = await window.supabaseClient
      .from('shift_swaps')
      .select('id, original_user_id, target_user_id, week_range, details, created_at')
      .eq('status', 'Pending')
      .order('created_at', { ascending: true });
    const swapBody = document.getElementById('shift-swap-body');
    const swapSection = document.getElementById('pending-shift-swap-section');
    if (swapBody) {
      swapBody.innerHTML = '';
      if (swapData && swapData.length > 0) {
        swapData.forEach((req) => {
          pendingCount++;
          const origEmp = state.employeeMap[req.original_user_id];
          const origName = origEmp ? origEmp.name : 'Unknown';
          const targetEmp = req.target_user_id ? state.employeeMap[req.target_user_id] : null;
          const targetName = targetEmp ? targetEmp.name : '—';
          const avatarUrl =
            (origEmp && origEmp.avatar) ||
            "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%23ccc'><path d='M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z'/></svg>";
          const detailsText = req.details
            ? String(req.details).replace(/</g, '&lt;').replace(/>/g, '&gt;')
            : '<span style="color: var(--text-muted);">—</span>';
          const tr = document.createElement('tr');
          tr.innerHTML = `
            <td style="font-weight: bold; display: flex; align-items: center; justify-content: flex-start; gap: 10px;">
              <img src="${escHtml(avatarUrl)}" class="avatar-circle" />
              ${escHtml(origName)}
            </td>
            <td>${escHtml(targetName)}</td>
            <td>${escHtml(req.week_range || '—')}</td>
            <td style="max-width: 220px;">${detailsText}</td>
            <td>
              <button class="btn btn-success btn-sm btn-approve-swap" data-id="${req.id}"
                data-orig="${req.original_user_id || ''}" data-target="${req.target_user_id || ''}">Approve</button>
              <button class="btn btn-danger btn-sm btn-deny-swap" data-id="${req.id}"
                data-orig="${req.original_user_id || ''}" data-target="${req.target_user_id || ''}">Deny</button>
            </td>
          `;
          swapBody.appendChild(tr);
        });
        if (swapSection) swapSection.classList.remove('hidden');
      } else {
        if (swapSection) swapSection.classList.add('hidden');
      }
    }

    // Approval badge
    const badge = document.getElementById('approval-badge');
    if (badge) {
      badge.textContent = pendingCount;
      badge.classList.toggle('hidden', pendingCount === 0);
    }

    // Wire CSV exports
    wireExportButtons(w1Range, w2Range);

    // Analytics
    const { calculateAnalytics, initCharts } = await import('./analytics.js');
    const analyticsSection = document.getElementById('manager-analytics-section');
    if (analyticsSection) {
      calculateAnalytics();
      if (!analyticsSection.classList.contains('hidden')) initCharts();
    }
  } catch (err) {
    showToast('Error: ' + (err.message || 'Failed to load timesheets'), 'error');
  }
}

function wireExportButtons(w1Range, w2Range) {
  // Weekly CSV
  const btnExportCsv = document.getElementById('btn-export-csv');
  if (btnExportCsv) {
    const fresh = btnExportCsv.cloneNode(true);
    btnExportCsv.parentNode.replaceChild(fresh, btnExportCsv);
    fresh.addEventListener('click', () => exportWeeklyCsv());
  }
  // Biweekly CSV
  const btnExportBiweekly = document.getElementById('btn-export-biweekly');
  if (btnExportBiweekly) {
    const fresh = btnExportBiweekly.cloneNode(true);
    btnExportBiweekly.parentNode.replaceChild(fresh, btnExportBiweekly);
    fresh.addEventListener('click', () => exportBiweeklyCsv(w1Range, w2Range));
  }
  // Monthly CSV
  const btnExportMonthly = document.getElementById('btn-export-monthly');
  if (btnExportMonthly) {
    const fresh = btnExportMonthly.cloneNode(true);
    btnExportMonthly.parentNode.replaceChild(fresh, btnExportMonthly);
    fresh.addEventListener('click', () => exportMonthlyCsv());
  }
}

const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
const fmtHrs = (h) => (Number(h) || 0).toFixed(2);
// Payroll exports flag PTO with a plain "PTO USED" marker (hours and pay for
// PTO are handled by payroll); "PTO USED x2" when more than one day.

function exportWeeklyCsv() {
  const rows = state.weeklyTimesheetRows || [];
  if (rows.length === 0) {
    showToast('No data to export', 'warning');
    return;
  }
  let csv =
    '#,Employee,Status,Wed,Thu,Fri,Sat,Sun,Mon,Tue,Total This Week,PTO,Rate,Commission ($),Est. Weekly Gross ($),Tax Status,Est. Taxes ($),Est. Net Pay ($),Last Week Total,System Auto-Sweep Flags (week)\n';
  let count = 1;
  rows.forEach((r) => {
    if (r.total === 0 && !r.isSalary && !(r.ptoDays > 0)) return;
    const estTaxes = calculateEstimatedTaxes(r.estGross, r.taxStatus, false, 52);
    const estNet = Math.max(0, r.estGross - estTaxes);
    const cells = [
      formatNameLastFirst(r.name),
      r.status,
      // A PTO day reads "PTO USED" in its own day column (plus any hours worked).
      ...r.days.map((h, i) => {
        const hrs = h > 0 ? h.toFixed(2) : '0';
        if (!(r.ptoByDay && r.ptoByDay[i] > 0)) return hrs;
        return h > 0 ? `${hrs} + PTO USED` : 'PTO USED';
      }),
      r.total.toFixed(2),
      ptoUsedLabel(r.ptoDays),
      r.rateText,
      (r.commission || 0).toFixed(2),
      r.estGross.toFixed(2),
      r.taxStatus,
      estTaxes.toFixed(2),
      estNet.toFixed(2),
      r.lastWeek.toFixed(2),
      r.autoSweepCount > 0 ? `AUTO_SWEEP x${r.autoSweepCount}` : '',
    ].map(csvCell);
    csv += `"${count++}",${cells.join(',')}\n`;
  });
  downloadCsv(csv, `Payroll_Export_${new Date().toLocaleDateString().replace(/\//g, '-')}.csv`);
  showToast('Payroll CSV Downloaded!');
}

function exportBiweeklyCsv(w1Range, w2Range) {
  const rows = state.biweeklyPayrollRows || [];
  if (rows.length === 0) {
    showToast('No data to export', 'warning');
    return;
  }
  let csv = `#,Employee,Week 1 (${w1Range}) (Hrs),Week 2 (${w2Range}) (Hrs),Biweekly Total (Hrs),PTO,Commission ($),Type,Rate/Salary,Est. Gross Pay ($),Tax Status,Est. Taxes ($),Est. Net Pay ($),System Auto-Sweep Flags (biweekly)\n`;
  let count = 1;
  rows.forEach((r) => {
    if (r.total === 0 && !r.isSalary && !(r.ptoDays > 0)) return;
    const estTaxes = calculateEstimatedTaxes(r.estGross, r.taxStatus, false, 26);
    const estNet = Math.max(0, r.estGross - estTaxes);
    const cells = [
      count++,
      formatNameLastFirst(r.name),
      fmtHrs(r.w1),
      fmtHrs(r.w2),
      fmtHrs(r.total),
      ptoUsedLabel(r.ptoDays),
      r.commission.toFixed(2),
      r.isSalary ? 'Salary' : 'Hourly',
      r.payRate,
      r.estGross.toFixed(2),
      r.taxStatus,
      estTaxes.toFixed(2),
      estNet.toFixed(2),
      r.autoSweepCount > 0 ? `AUTO_SWEEP x${r.autoSweepCount}` : '',
    ].map(csvCell);
    csv += cells.join(',') + '\n';
  });
  downloadCsv(
    csv,
    `Biweekly_Payroll_Export_${new Date().toLocaleDateString().replace(/\//g, '-')}.csv`,
  );
  showToast('Biweekly CSV Downloaded!');
}

function exportMonthlyCsv() {
  const rows = state.monthlyPayrollRows || [];
  if (rows.length === 0) {
    showToast('No data to export', 'warning');
    return;
  }
  let csv =
    '#,Employee,4 Weeks Ago,3 Weeks Ago,2 Weeks Ago,Last Week,This Week,Monthly Total (Hrs),PTO,Commission ($),Type,Rate/Salary,Est. Gross Pay ($),Tax Status,Est. Taxes ($),Est. Net Pay ($),System Auto-Sweep Flags (monthly)\n';
  let count = 1;
  rows.forEach((r) => {
    if (r.total === 0 && !r.isSalary && !(r.ptoDays > 0)) return;
    const estTaxes = calculateEstimatedTaxes(r.estGross, r.taxStatus, false, 12);
    const estNet = Math.max(0, r.estGross - estTaxes);
    const cells = [
      count++,
      formatNameLastFirst(r.name),
      ...r.weeks.map(fmtHrs),
      fmtHrs(r.total),
      ptoUsedLabel(r.ptoDays),
      r.commission.toFixed(2),
      r.isSalary ? 'Salary' : 'Hourly',
      r.payRate,
      r.estGross.toFixed(2),
      r.taxStatus,
      estTaxes.toFixed(2),
      estNet.toFixed(2),
      r.autoSweepCount > 0 ? `AUTO_SWEEP x${r.autoSweepCount}` : '',
    ].map(csvCell);
    csv += cells.join(',') + '\n';
  });
  downloadCsv(
    csv,
    `Monthly_Payroll_Export_${new Date().toLocaleDateString().replace(/\//g, '-')}.csv`,
  );
  showToast('Monthly CSV Downloaded!');
}

// --- Manage Logs Modal ---
async function insertAutoSweepClearedMarker(deletedOut) {
  const IN_LIKE = ['IN', 'CLOCK_IN', 'END_LUNCH', 'START_LUNCH'];
  const sweepDate = new Date(deletedOut.created_at);
  // Look back only — never attach the clear marker to a newer next-day IN.
  const windowStart = new Date(sweepDate.getTime() - 20 * 3600000).toISOString();

  const { data: ins } = await window.supabaseClient
    .from('time_logs')
    .select('created_at')
    .eq('user_id', deletedOut.user_id)
    .in('action', IN_LIKE)
    .gte('created_at', windowStart)
    .lte('created_at', deletedOut.created_at)
    .order('created_at', { ascending: false })
    .limit(1);

  const inAt = pickOpenInCreatedAtForSweepOut(ins, deletedOut.created_at) || deletedOut.created_at;
  await window.supabaseClient
    .from('time_logs')
    .insert(buildAutoSweepClearedRow(deletedOut.user_id, inAt));
}

// Punches go back 2 years, so the list loads a page at a time.
const LOGS_PAGE = 100;
let logsShown = 0;

async function loadEmployeeLogs({ older = false } = {}) {
  const manageLogsBody = document.getElementById('manage-logs-body');
  const btnOlder = document.getElementById('btn-older-logs');
  const from = older ? logsShown : 0;
  if (!state.selectedEmployeeForLogs || !manageLogsBody) return;
  try {
    const { data, error } = await window.supabaseClient
      .from('time_logs')
      .select('id, user_id, action, created_at, edited_by_manager, photo_base64')
      .eq('user_id', state.selectedEmployeeForLogs)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, from + LOGS_PAGE - 1);
    if (error) throw error;

    if (!older) manageLogsBody.innerHTML = '';
    logsShown = from + data.length;
    if (btnOlder) btnOlder.classList.toggle('hidden', data.length < LOGS_PAGE);
    data
      .filter((log) => log.action !== AUTO_SWEEP_CLEARED_ACTION)
      .forEach((log) => {
      const time = new Date(log.created_at).toLocaleString('en-US', {
        timeZone: 'America/Chicago',
      });
      const colors = {
        IN: 'var(--success)',
        CLOCK_IN: 'var(--success)',
        OUT: 'var(--danger)',
        CLOCK_OUT: 'var(--danger)',
        START_LUNCH: 'var(--warning)',
        END_LUNCH: 'var(--primary)',
        TIMESHEET_APPROVED: '#00BCD4',
      };
      const color = colors[log.action] || 'var(--text)';
      const editedBy = log.edited_by_manager
        ? `<span style="font-size:0.8rem;color:var(--warning);">[Edited] ${escHtml(log.edited_by_manager)}</span>`
        : '-';

      const tr = document.createElement('tr');
      if (log.photo_base64) {
        const img = document.createElement('img');
        img.src = log.photo_base64;
        img.dataset.fullPhoto = 'true';
        img.style.cssText =
          'width:40px;height:40px;border-radius:5px;object-fit:cover;cursor:pointer;border:1px solid var(--border);';
        img.title = 'Click to view full photo';
        const photoTd = document.createElement('td');
        photoTd.appendChild(img);
        tr.appendChild(photoTd);
      } else {
        const photoTd = document.createElement('td');
        photoTd.innerHTML =
          '<span style="color:var(--text-muted);font-size:0.8rem;">No Photo</span>';
        tr.appendChild(photoTd);
      }

      const restHtml = `
        <td><span style="color:${color};font-weight:bold;">${log.action.replace('_', ' ')}</span></td>
        <td>${time}</td>
        <td>${editedBy}</td>
        <td style="display:flex;gap:5px;">
          <button class="btn-edit-log btn-ghost" data-id="${log.id}" data-action="${log.action}" data-time="${log.created_at}"
            style="padding:5px 10px;border-radius:4px;border:1px solid var(--border);font-size:0.8rem;cursor:pointer;">Edit</button>
          <button class="btn-danger btn-delete-log" data-id="${log.id}"
            style="padding:5px 10px;font-size:0.8rem;border:none;cursor:pointer;border-radius:4px;">Delete</button>
        </td>`;
      tr.insertAdjacentHTML('beforeend', restHtml);
      manageLogsBody.appendChild(tr);
    });
  } catch (err) {
    showToast('Failed to load employee logs: ' + (err.message || ''), 'error');
  }
}

// Approve a requested PIN or password. Neither is ever sent to this page.
async function approveReset(kind, userId) {
  const what = kind === 'pin' ? 'PIN change' : 'password reset';
  try {
    const result = await callServer('staff_approve_reset', { p_kind: kind, p_user_id: userId });
    if (result === 'in_use') {
      showToast(
        'Another employee already uses that PIN. Reject it and ask for a different one.',
        'error',
      );
      return;
    }
    showToast(result === 'gone' ? 'That request was already handled.' : `Approved the ${what}.`);
    loadTimesheets();
  } catch (err) {
    showToast(serverMessage(err, `Failed to approve the ${what}.`), 'error');
  }
}

// The database refuses everyone else too, and anyone above your own role.
const PIN_VIEW_ROLES = ['Admin', 'Manager', 'Site Manager', 'Assistant Site Manager'];

function hideCurrentPin() {
  const value = document.getElementById('edit-employee-current-pin');
  if (value) value.textContent = '••••';
  const button = document.getElementById('btn-show-employee-pin');
  if (button) button.textContent = 'Show PIN';
  document.getElementById('edit-employee-current-pin-note')?.classList.add('hidden');
}

async function toggleCurrentPin() {
  const button = document.getElementById('btn-show-employee-pin');
  const userId = state.selectedEmployeeForLogs;
  if (!button || !userId) return;
  const showing = button.textContent === 'Hide PIN';
  hideCurrentPin();
  if (showing) return;
  button.disabled = true;
  try {
    const { pin } = await callServer('staff_view_pin', { p_user_id: userId });
    if (state.selectedEmployeeForLogs !== userId) return; // someone else is open now
    if (pin) {
      document.getElementById('edit-employee-current-pin').textContent = pin;
      button.textContent = 'Hide PIN';
    } else {
      document.getElementById('edit-employee-current-pin-note').classList.remove('hidden');
    }
  } catch (err) {
    showToast(serverMessage(err, 'Could not load the PIN.'), 'error');
  } finally {
    button.disabled = false;
  }
}

// Give someone a new PIN from Edit Employee. The database signs them out
// everywhere, keeps PINs unique, and refuses to change someone above your role.
async function setEmployeePin() {
  const input = document.getElementById('edit-employee-pin');
  const userId = state.selectedEmployeeForLogs;
  const pin = input ? input.value.trim() : '';
  if (!userId) return;
  if (!/^\d{4}$/.test(pin)) {
    showToast('Enter a new 4-digit PIN', 'error');
    return;
  }
  const button = document.getElementById('btn-set-employee-pin');
  if (button) button.disabled = true;
  try {
    const { data, error } = await window.supabaseClient
      .from('users')
      .update({ pin, pending_pin: null })
      .eq('id', userId)
      .select('id');
    if (error?.code === '23505') {
      showToast('Another employee already uses that PIN. Pick a different one.', 'error');
      return;
    }
    if (error) throw error;
    if (!data?.length) throw new Error('No account was changed');
    input.value = '';
    hideCurrentPin();
    const name = state.employeeMap[userId]?.name || 'this employee';
    showToast(`New PIN saved for ${name}.`);
    await renewOwnSignIn(userId, () => loginWithPin(pin), 'PIN');
    loadTimesheets();
  } catch (err) {
    showToast(serverMessage(err, 'Failed to change the PIN.'), 'error');
  } finally {
    if (button) button.disabled = false;
  }
}

// Changing your own PIN or password ends your sign-in too, so sign in again with
// the new one.
async function renewOwnSignIn(userId, signIn, what) {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem('lcw_web_user') || 'null');
  } catch {
    /* unreadable: nobody is remembered on this device */
  }
  const holders = ['currentManager', 'currentUser', 'currentPortalEmployee'].filter(
    (key) => state[key]?.id === userId,
  );
  if (!holders.length && saved?.id !== userId) return;
  const { user } = await signIn().catch(() => ({}));
  if (!user) {
    showToast(`Your new ${what} is saved. Sign out, then sign in with it.`, 'warning');
    return;
  }
  holders.forEach((key) => {
    state[key] = user;
  });
  if (saved?.id === userId) localStorage.setItem('lcw_web_user', JSON.stringify(user));
}

// The database explains when someone's role isn't allowed to do something.
function serverMessage(err, fallback) {
  return err?.code === '42501' && !/row-level security|permission denied/.test(err.message)
    ? err.message
    : fallback;
}

// --- Module Init ---
export function init() {
  // Manager login
  const btnManagerLogin = document.getElementById('btn-manager-login');
  if (btnManagerLogin) {
    btnManagerLogin.addEventListener('click', async () => {
      const username = document.getElementById('manager-username-input')?.value.trim();
      const password = document.getElementById('manager-password-input')?.value;
      if (!username || !password) return;

      try {
        await signInManager(username, password, () => {
          // "Remember me" keeps the name only, never the password.
          if (document.getElementById('manager-remember-me')?.checked) {
            localStorage.setItem('managerRememberUser', username);
          } else {
            localStorage.removeItem('managerRememberUser');
          }
        });
      } catch (err) {
        showToast('Error during login. Check your connection.', 'error');
      }
    });
  }

  // Payroll login
  const btnPayrollLogin = document.getElementById('btn-payroll-login');
  if (btnPayrollLogin) {
    btnPayrollLogin.addEventListener('click', async () => {
      const username = document.getElementById('payroll-username-input')?.value.trim();
      const password = document.getElementById('payroll-password-input')?.value;
      if (!username || !password) return;
      try {
        await signInManager(username, password);
      } catch (err) {
        showToast('Error during login. Check your connection.', 'error');
      }
    });
  }

  // 2FA verify
  const btnSubmit2FA = document.getElementById('btn-submit-2fa');
  const verify2FAPin = document.getElementById('verify-2fa-pin');
  const modal2FAVerify = document.getElementById('modal-2fa-verify');
  if (btnSubmit2FA) {
    btnSubmit2FA.addEventListener('click', async () => {
      if (!pendingTwoStep) return;
      const { username, password, finish } = pendingTwoStep;
      try {
        const code = verify2FAPin?.value || '';
        const { user, error } = await loginWithPassword(username, password, code);
        if (!user) {
          showToast(error || 'Invalid 2-Step PIN', 'error');
          if (verify2FAPin) verify2FAPin.value = '';
          return;
        }
        pendingTwoStep = null;
        if (modal2FAVerify) modal2FAVerify.classList.add('hidden');
        finish(user);
      } catch (err) {
        showToast('Error during login. Check your connection.', 'error');
      }
    });
  }

  // Older versions kept the password on this device. Remove it.
  localStorage.removeItem('managerRememberPass');
  const rememberedName = localStorage.getItem('managerRememberUser');
  if (rememberedName) {
    const nameInput = document.getElementById('manager-username-input');
    const rememberBox = document.getElementById('manager-remember-me');
    if (nameInput) nameInput.value = rememberedName;
    if (rememberBox) rememberBox.checked = true;
  }

  // Schedule page manager login
  const btnScheduleLoginSubmit = document.getElementById('btn-schedule-login-submit');
  if (btnScheduleLoginSubmit) {
    btnScheduleLoginSubmit.addEventListener('click', async () => {
      const username = document.getElementById('schedule-manager-username')?.value;
      const password = document.getElementById('schedule-manager-password')?.value;
      if (!username || !password) return;
      try {
        await signInManager(username, password, () => {
          ['schedule-manager-username', 'schedule-manager-password'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) el.value = '';
          });
        });
      } catch (err) {
        showToast('Error during login.', 'error');
      }
    });
  }

  // Timesheet + payroll history delegation
  const timesheetGrid = document.getElementById('timesheet-grid');
  const biweeklyHistoryBody = document.getElementById('biweekly-history-body-payroll');
  const monthlyArchiveBody = document.getElementById('monthly-archive-body-payroll');

  [timesheetGrid, biweeklyHistoryBody, monthlyArchiveBody].forEach((container) => {
    if (container) {
      container.addEventListener('click', (e) => {
        const btn = e.target.closest('.btn-manage-logs');
        if (btn) {
          openManageLogs(btn.dataset.id, btn.dataset.name);
        }
      });
    }
  });

  // Pending approvals delegation
  const pendingPinsBody = document.getElementById('pending-pins-body');
  if (pendingPinsBody) {
    pendingPinsBody.addEventListener('click', async (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const { id } = btn.dataset;
      if (!id) return;

      if (btn.classList.contains('btn-approve-pin')) {
        await approveReset('pin', id);
      } else if (btn.classList.contains('btn-reject-pin')) {
        try {
          const { error } = await window.supabaseClient
            .from('users')
            .update({ pending_pin: null })
            .eq('id', id);
          if (error) throw error;
          showToast('PIN request rejected');
          loadTimesheets();
        } catch (err) {
          showToast('Failed to reject PIN request.', 'error');
        }
      } else if (btn.classList.contains('btn-approve-pwd')) {
        await approveReset('password', id);
      } else if (btn.classList.contains('btn-reject-pwd')) {
        try {
          const { error } = await window.supabaseClient
            .from('users')
            .update({ pending_password: null })
            .eq('id', id);
          if (error) throw error;
          showToast('Password reset rejected');
          loadTimesheets();
        } catch (err) {
          showToast('Failed to reject password reset.', 'error');
        }
      } else if (btn.classList.contains('btn-approve-account')) {
        try {
          const { error } = await window.supabaseClient
            .from('users')
            .update({ is_approved: true })
            .eq('id', id);
          if (error) throw error;
          showToast('Account approved!');
          loadTimesheets();
        } catch (err) {
          showToast(serverMessage(err, 'Failed to approve account.'), 'error');
        }
      } else if (btn.classList.contains('btn-reject-account')) {
        try {
          const { error } = await window.supabaseClient.from('users').delete().eq('id', id);
          if (error) throw error;
          showToast('Account request removed');
          loadTimesheets();
        } catch (err) {
          showToast(serverMessage(err, 'Failed to reject account.'), 'error');
        }
      }
    });
  }

  // Time off delegation
  const managerTimeoffBody = document.getElementById('manager-timeoff-body');
  if (managerTimeoffBody) {
    managerTimeoffBody.addEventListener('click', async (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const { id } = btn.dataset;
      if (!id) return;
      if (btn.classList.contains('btn-approve-timeoff')) {
        const ptoDays = Number(btn.dataset.ptoDays) || 0;
        const ptoLeft = btn.dataset.ptoLeft === '' ? null : Number(btn.dataset.ptoLeft);
        if (ptoDays > 0 && btn.dataset.lateNotice !== '') {
          const n = Number(btn.dataset.lateNotice);
          const ok = await confirmAppDialog({
            title: 'Less Than 2 Weeks Notice',
            message: `${btn.dataset.name} asked for planned PTO only ${n} day${n === 1 ? '' : 's'} ahead. PTO needs 2 weeks' notice unless it's a sick day or rain day. Approve it as PTO anyway?`,
            confirmLabel: 'Approve',
            tone: 'primary',
          });
          if (!ok) return;
        }
        if (ptoDays > 0 && ptoLeft !== null && ptoDays > ptoLeft) {
          const ok = await confirmAppDialog({
            title: 'Not Enough PTO',
            message: `${btn.dataset.name} is asking for ${ptoDays} PTO day${ptoDays === 1 ? '' : 's'} but has ${ptoLeft} left. Approve anyway?`,
            confirmLabel: 'Approve',
            tone: 'primary',
          });
          if (!ok) return;
        }
        try {
          const { error } = await window.supabaseClient
            .from('time_off_requests')
            .update({ status: 'Approved' })
            .eq('id', id);
          if (error) throw error;
          // Approving a PTO request records its days as used PTO (database trigger).
          showToast(ptoDays > 0 ? `PTO approved — ${ptoDays} day${ptoDays === 1 ? '' : 's'}` : 'Time off approved!');
          loadTimesheets();
        } catch (err) {
          showToast('Failed to approve time off.', 'error');
        }
      } else if (btn.classList.contains('btn-deny-timeoff')) {
        try {
          const { error } = await window.supabaseClient
            .from('time_off_requests')
            .update({ status: 'Denied' })
            .eq('id', id);
          if (error) throw error;
          showToast('Time off denied.');
          loadTimesheets();
        } catch (err) {
          showToast('Failed to deny time off.', 'error');
        }
      }
    });
  }

  // Early clock-in approval delegation
  const earlyBodyEl = document.getElementById('early-clockin-body');
  if (earlyBodyEl) {
    earlyBodyEl.addEventListener('click', async (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const { id } = btn.dataset;
      if (!id) return;
      if (btn.classList.contains('btn-approve-early')) {
        try {
          const { error } = await window.supabaseClient
            .from('early_clockin_approvals')
            .update({ status: 'approved', approved_by: managerName() })
            .eq('id', id);
          if (error) throw error;
          showToast('Early clock-in approved!');
          loadTimesheets();
        } catch (err) {
          showToast('Failed to approve.', 'error');
        }
      } else if (btn.classList.contains('btn-deny-early')) {
        try {
          const { error } = await window.supabaseClient
            .from('early_clockin_approvals')
            .update({ status: 'denied', approved_by: managerName() })
            .eq('id', id);
          if (error) throw error;
          showToast('Early clock-in denied.');
          loadTimesheets();
        } catch (err) {
          showToast('Failed to deny.', 'error');
        }
      }
    });
  }

  // Missed-punch request approvals
  const missedBodyEl = document.getElementById('missed-punch-body');
  if (missedBodyEl) {
    missedBodyEl.addEventListener('click', async (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const { id, user, action, time } = btn.dataset;
      if (!id) return;
      const manager = managerName();
      if (btn.classList.contains('btn-approve-missed')) {
        btn.disabled = true;
        try {
          // Claim the request first, so two managers approving it at the same
          // time (or a double-tap) can't add the punch twice.
          const { data: claimed, error: claimErr } = await window.supabaseClient
            .from('missed_punch_requests')
            .update({ status: 'approved', reviewed_by: manager })
            .eq('id', id)
            .eq('status', 'pending')
            .select('id');
          if (claimErr) throw claimErr;
          if (!claimed || claimed.length === 0) {
            showToast('This request was already handled.', 'warning');
            loadTimesheets();
            return;
          }
          // Add the punch the employee missed, tagged so it's clearly a
          // manager-approved correction.
          const { error: insertErr } = await window.supabaseClient.from('time_logs').insert([
            {
              user_id: user,
              action: action,
              created_at: new Date(time).toISOString(),
              edited_by_manager: `${manager} (missed-punch)`,
            },
          ]);
          if (insertErr) {
            // Put the request back so it isn't lost.
            await window.supabaseClient
              .from('missed_punch_requests')
              .update({ status: 'pending', reviewed_by: null })
              .eq('id', id);
            throw insertErr;
          }
          showToast('Missed punch approved and added.');
          loadTimesheets();
        } catch (err) {
          btn.disabled = false;
          showToast('Failed to approve request.', 'error');
        }
      } else if (btn.classList.contains('btn-deny-missed')) {
        try {
          const { error } = await window.supabaseClient
            .from('missed_punch_requests')
            .update({ status: 'denied', reviewed_by: manager })
            .eq('id', id)
            .eq('status', 'pending');
          if (error) throw error;
          showToast('Missed-punch request denied.');
          loadTimesheets();
        } catch (err) {
          showToast('Failed to deny request.', 'error');
        }
      }
    });
  }

  // Shift swap approvals
  const swapBodyEl = document.getElementById('shift-swap-body');
  if (swapBodyEl) {
    swapBodyEl.addEventListener('click', async (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const { id, orig, target } = btn.dataset;
      if (!id) return;
      const isApprove = btn.classList.contains('btn-approve-swap');
      const isDeny = btn.classList.contains('btn-deny-swap');
      if (!isApprove && !isDeny) return;

      btn.disabled = true;
      try {
        const { error: swapErr } = await window.supabaseClient
          .from('shift_swaps')
          .update({ status: isApprove ? 'Approved' : 'Denied' })
          .eq('id', id);
        if (swapErr) throw swapErr;

        // Notify both employees involved in the swap. Isolated so a
        // CORS/network failure doesn't block the approval itself.
        const targetIds = [orig, target].filter(Boolean);
        if (targetIds.length) {
          try {
            await callServer('staff_notify_users', {
              p_user_ids: targetIds,
              p_title: isApprove ? '✅ Shift Swap Approved' : '❌ Shift Swap Denied',
              p_body: isApprove
                ? 'Your shift swap request has been approved.'
                : 'Your shift swap request was denied.',
            });
          } catch (pushErr) {
            console.warn('Failed to send shift-swap notification:', pushErr);
          }
        }

        showToast(isApprove ? 'Shift swap approved!' : 'Shift swap denied.');
        loadTimesheets();
      } catch (err) {
        btn.disabled = false;
        showToast('Failed to update swap request.', 'error');
      }
    });
  }

  // Manage logs modal
  const modalManageLogs = document.getElementById('modal-manage-logs');
  const manageLogsBody = document.getElementById('manage-logs-body');
  const btnCloseManage = document.getElementById('btn-close-manage');
  const btnDeleteEmployee = document.getElementById('btn-delete-employee');
  const btnAddLog = document.getElementById('btn-add-log');
  const modalEditPunch = document.getElementById('modal-edit-punch');
  const editPunchAction = document.getElementById('edit-punch-action');
  const editPunchDatetime = document.getElementById('edit-punch-datetime');
  const btnCancelEditPunch = document.getElementById('btn-cancel-edit-punch');
  const btnSaveEditPunch = document.getElementById('btn-save-edit-punch');

  if (btnCloseManage) {
    btnCloseManage.addEventListener('click', () => {
      if (modalManageLogs) modalManageLogs.classList.add('hidden');
      state.selectedEmployeeForLogs = null;
      loadTimesheets();
    });
  }

  document
    .getElementById('btn-older-logs')
    ?.addEventListener('click', () => loadEmployeeLogs({ older: true }));

  if (btnDeleteEmployee) {
    btnDeleteEmployee.addEventListener('click', async () => {
      if (!state.selectedEmployeeForLogs) return;
      const id = state.selectedEmployeeForLogs;
      const ok = await confirmAppDialog({
        title: 'Remove Employee',
        message:
          "Remove this employee? They won't be able to sign in and will come off new schedules. Their punches and PTO are kept for payroll records.",
        confirmLabel: 'Remove Employee',
      });
      if (!ok) return;
      try {
        const { data: user, error: findErr } = await window.supabaseClient
          .from('users')
          .select('name')
          .eq('id', id)
          .single();
        if (findErr) throw findErr;
        // Keep the row: deleting it would delete their punches too. Renaming and
        // clearing the PIN lets a rehire use the same name and PIN.
        const { error } = await window.supabaseClient
          .from('users')
          .update({
            removed_at: new Date().toISOString(),
            is_approved: false,
            name: `${user.name} (removed)`,
            pin: `removed-${id}`,
            password: null,
            pending_pin: null,
            pending_password: null,
            push_token: null,
            two_factor_enabled: false,
            two_factor_pin: null,
          })
          .eq('id', id);
        if (error) throw error;
        // PTO they already took belongs to their record now, so re-saving that
        // week's schedule without them can't drop it.
        const { error: ptoErr } = await window.supabaseClient
          .from('pto_days')
          .update({ schedule_id: null })
          .eq('user_id', id)
          .lte('pto_date', toDateKey(new Date()));
        if (ptoErr) console.warn('Could not detach PTO from schedules', ptoErr);
        showToast('Employee removed. Their payroll records are kept.');
        if (modalManageLogs) modalManageLogs.classList.add('hidden');
        state.selectedEmployeeForLogs = null;
        loadTimesheets();
      } catch (err) {
        showToast(serverMessage(err, 'Failed to remove employee. Nothing was changed.'), 'error');
      }
    });
  }

  if (manageLogsBody) {
    manageLogsBody.addEventListener('click', async (e) => {
      const btnDelete = e.target.closest('.btn-delete-log');
      const btnEdit = e.target.closest('.btn-edit-log');

      if (btnDelete) {
        const logId = btnDelete.dataset.id;
        const ok = await confirmAppDialog({
          title: 'Delete Punch',
          message: 'Delete this punch? This cannot be undone.',
          confirmLabel: 'Delete Punch',
        });
        if (!ok) return;
        try {
          const { data: existing, error: fetchErr } = await window.supabaseClient
            .from('time_logs')
            .select('id, user_id, action, created_at, edited_by_manager')
            .eq('id', logId)
            .maybeSingle();
          if (fetchErr) throw fetchErr;

          // Insert the clear marker BEFORE deleting so a concurrent hourly
          // sweep cannot recreate the OUT in the gap.
          if (existing?.edited_by_manager === SYSTEM_AUTO_SWEEP_LABEL) {
            await insertAutoSweepClearedMarker(existing);
          }

          const { error } = await window.supabaseClient.from('time_logs').delete().eq('id', logId);
          if (error) throw error;

          showToast('Log deleted successfully');
          await loadEmployeeLogs();
          loadTimesheets();
        } catch (err) {
          showToast('Failed to delete log.', 'error');
        }
      } else if (btnEdit) {
        state.currentEditingPunchId = btnEdit.dataset.id;
        if (editPunchAction) editPunchAction.value = btnEdit.dataset.action;
        const d = new Date(btnEdit.dataset.time);
        const localISO = new Date(d.getTime() - d.getTimezoneOffset() * 60000)
          .toISOString()
          .slice(0, 16);
        if (editPunchDatetime) editPunchDatetime.value = localISO;
        if (modalEditPunch) {
          ensureModalTopLevel(modalEditPunch);
          modalEditPunch.classList.remove('hidden');
        }
      } else if (e.target.dataset.fullPhoto === 'true') {
        openFullPhoto(e.target.src);
      }
    });
  }

  if (btnCancelEditPunch) {
    btnCancelEditPunch.addEventListener('click', () => {
      if (modalEditPunch) modalEditPunch.classList.add('hidden');
      state.currentEditingPunchId = null;
    });
  }

  if (btnSaveEditPunch) {
    btnSaveEditPunch.addEventListener('click', async () => {
      if (!state.currentEditingPunchId) return;
      const localDate = new Date(editPunchDatetime.value);
      if (isNaN(localDate.getTime())) {
        showToast('Invalid date/time', 'error');
        return;
      }
      try {
        const { error } = await window.supabaseClient
          .from('time_logs')
          .update({
            action: editPunchAction.value,
            created_at: localDate.toISOString(),
            // Also marks an auto clock-out as corrected, so the hourly check
            // doesn't move it back to the scheduled time.
            edited_by_manager: managerName(),
          })
          .eq('id', state.currentEditingPunchId);
        if (error) throw error;
        showToast('Punch updated successfully!');
        if (modalEditPunch) modalEditPunch.classList.add('hidden');
        state.currentEditingPunchId = null;
        await loadEmployeeLogs();
        loadTimesheets();
      } catch (err) {
        showToast('Failed to update punch.', 'error');
      }
    });
  }

  if (btnAddLog) {
    btnAddLog.addEventListener('click', async () => {
      if (!state.selectedEmployeeForLogs) return;
      const action = document.getElementById('new-log-action')?.value;
      const timeVal = document.getElementById('new-log-time')?.value;
      if (!timeVal) {
        showToast('Please select a date and time', 'error');
        return;
      }
      try {
        const { error } = await window.supabaseClient.from('time_logs').insert([
          {
            user_id: state.selectedEmployeeForLogs,
            action,
            created_at: new Date(timeVal).toISOString(),
            edited_by_manager: managerName(),
          },
        ]);
        if (error) throw error;
        showToast('Manual punch added');
        const newLogTime = document.getElementById('new-log-time');
        if (newLogTime) newLogTime.value = '';
        await loadEmployeeLogs();
        loadTimesheets();
      } catch (err) {
        showToast('Failed to add manual log.', 'error');
      }
    });
  }

  // Save employee details
  const btnSaveEmployeeDetails = document.getElementById('btn-save-employee-details');
  if (btnSaveEmployeeDetails) {
    btnSaveEmployeeDetails.addEventListener('click', async () => {
      if (!state.selectedEmployeeForLogs) return;
      const firstName = document.getElementById('edit-employee-first-name')?.value.trim();
      const lastName = document.getElementById('edit-employee-last-name')?.value.trim();
      const loginName = document.getElementById('edit-employee-login-name')?.value.trim();
      const payRate = parseFloat(document.getElementById('edit-employee-pay-rate')?.value) || 0;
      const isSalary = document.getElementById('edit-employee-is-salary')?.checked || false;
      const taxStatusEl = document.getElementById('edit-employee-tax-status');
      const taxStatus = taxStatusEl ? taxStatusEl.value : null;
      const roleEl = document.getElementById('edit-employee-role');
      const role = roleEl ? roleEl.value : 'Employee';
      const managerPassword = document.getElementById('edit-employee-password')?.value || '';
      // Only write the start date when the manager changed it, so saving other
      // details on a database without the PTO migration still works normally.
      const hireEl = document.getElementById('edit-employee-hire-date');
      const hireRaw = hireEl ? hireEl.value : '';
      const hireChanged = !!hireEl && hireRaw !== hireEl.dataset.original;
      const hireDate = hireRaw || null;

      if (!firstName || !lastName || !loginName) {
        showToast('All name fields are required', 'error');
        return;
      }

      const isLeadership = role !== 'Employee';
      const oldRole = state.employeeMap[state.selectedEmployeeForLogs]?.role || 'Employee';
      // Require a password when promoting an Employee into a leadership role (they have none yet).
      if (isLeadership && !managerPassword && oldRole === 'Employee') {
        showToast('Set a manager password for this leadership role', 'error');
        return;
      }

      const payrollName = `${lastName}, ${firstName}`;
      try {
        const payload = {
          name: loginName,
          payroll_name: payrollName,
          pay_rate: payRate,
          is_salary: isSalary,
          role: role,
        };
        if (taxStatus !== null) payload.tax_status = taxStatus;
        if (hireChanged) payload.hire_date = hireDate;
        if (isLeadership) {
          if (managerPassword) payload.password = managerPassword; // set / change dashboard password
          // otherwise keep their existing password
        } else {
          payload.password = null; // demoted to Employee → revoke dashboard access
        }

        const { error } = await window.supabaseClient
          .from('users')
          .update(payload)
          .eq('id', state.selectedEmployeeForLogs);
        let hireSaved = hireChanged;
        // Not allowed (say, editing someone above your role): saving less won't help.
        if (error?.code === '42501') throw error;
        if (error) {
          hireSaved = false;
          // Retry without optional columns
          const { error: retryError } = await window.supabaseClient
            .from('users')
            .update({ name: loginName, payroll_name: payrollName, pay_rate: payRate })
            .eq('id', state.selectedEmployeeForLogs);
          if (retryError) throw retryError;
          showToast('Saved (some optional fields skipped — check Supabase schema)', 'warning');
        } else {
          showToast('Employee details updated!');
          if (payload.password) {
            await renewOwnSignIn(
              state.selectedEmployeeForLogs,
              () => loginWithPassword(loginName, managerPassword),
              'password',
            );
          }
        }

        if (state.employeeMap[state.selectedEmployeeForLogs]) {
          Object.assign(state.employeeMap[state.selectedEmployeeForLogs], {
            name: loginName,
            payroll_name: payrollName,
            pay_rate: payRate,
            is_salary: isSalary,
            tax_status: taxStatus,
            role: role,
          });
          if (hireSaved) state.employeeMap[state.selectedEmployeeForLogs].hire_date = hireDate;
        }
        if (hireSaved) {
          hireEl.dataset.original = hireRaw;
          loadPtoForCounter(state.selectedEmployeeForLogs);
        }
        const pwdEl = document.getElementById('edit-employee-password');
        if (pwdEl) pwdEl.value = '';
        toggleEditEmployeePassword();
        // They typed a new PIN too and pressed this button instead of Set New PIN.
        if (document.getElementById('edit-employee-pin')?.value.trim()) await setEmployeePin();
        else loadTimesheets();
      } catch (err) {
        showToast(serverMessage(err, 'Error updating employee details.'), 'error');
      }
    });
  }

  document.getElementById('btn-set-employee-pin')?.addEventListener('click', setEmployeePin);
  document.getElementById('btn-show-employee-pin')?.addEventListener('click', toggleCurrentPin);

  // Employee-details role change → reveal/hide the manager password field
  const editEmployeeRoleEl = document.getElementById('edit-employee-role');
  if (editEmployeeRoleEl) editEmployeeRoleEl.addEventListener('change', toggleEditEmployeePassword);

  // Edit Employees (Manager tab) — details/role management list
  const btnShowEditEmployees = document.getElementById('btn-show-edit-employees');
  const modalEditEmployees = document.getElementById('modal-edit-employees');
  const btnCloseEditEmployees = document.getElementById('btn-close-edit-employees');
  const editEmployeesBody = document.getElementById('edit-employees-body');
  const editEmployeesSearch = document.getElementById('edit-employees-search');

  function renderEditEmployees(filter = '') {
    if (!editEmployeesBody) return;
    const f = filter.trim().toLowerCase();
    const emps = Object.values(state.employeeMap || {})
      .filter(
        (e) =>
          !f ||
          (e.payroll_name || '').toLowerCase().includes(f) ||
          (e.name || '').toLowerCase().includes(f),
      )
      .sort(
        (a, b) =>
          !!a.removed_at - !!b.removed_at ||
          (a.payroll_name || a.name || '').localeCompare(b.payroll_name || b.name || ''),
      );

    if (!emps.length) {
      editEmployeesBody.innerHTML =
        '<tr><td colspan="4" style="text-align:center;color:var(--text-muted);padding:15px;">No employees found</td></tr>';
      return;
    }
    editEmployeesBody.innerHTML = emps
      .map((e) => {
        const displayName = e.payroll_name || e.name || 'Unknown';
        if (e.removed_at)
          return `<tr style="opacity:0.75;">
        <td>${escHtml(displayName)}</td>
        <td>Removed ${new Date(e.removed_at).toLocaleDateString('en-US', { timeZone: 'America/Chicago' })}</td>
        <td>—</td>
        <td><button class="btn-ghost btn-edit-emp" data-records="1" data-id="${escHtml(e.id)}" data-name="${escHtml(displayName)}" style="padding:5px 10px;font-size:0.8rem;cursor:pointer;border-radius:4px;border:1px solid var(--border);">Records</button></td>
      </tr>`;
        return `<tr>
        <td>${escHtml(displayName)}</td>
        <td>${escHtml(e.role || 'Employee')}</td>
        <td style="${e.pto && e.pto.left <= 0 ? 'color:var(--danger);font-weight:bold;' : ''}">${e.pto ? `${e.pto.left}${e.pto.hasStartDate ? '' : ' <span style="font-size:0.75rem;color:var(--text-muted);">(no start date)</span>'}` : '—'}</td>
        <td><button class="btn-primary btn-edit-emp" data-id="${escHtml(e.id)}" data-name="${escHtml(displayName)}" style="padding:5px 10px;font-size:0.8rem;cursor:pointer;border-radius:4px;border:none;">Edit</button></td>
      </tr>`;
      })
      .join('');
  }

  if (btnShowEditEmployees) {
    btnShowEditEmployees.addEventListener('click', async () => {
      if (modalEditEmployees) modalEditEmployees.classList.remove('hidden');
      if (editEmployeesSearch) editEmployeesSearch.value = '';
      if (editEmployeesBody)
        editEmployeesBody.innerHTML =
          '<tr><td colspan="3" style="text-align:center;color:var(--text-muted);padding:15px;">Loading…</td></tr>';
      if (!Object.keys(state.employeeMap || {}).length) await loadTimesheets();
      renderEditEmployees('');
    });
  }

  // Timesheet quick-action card — jump to the Weekly Timesheet view
  const btnShowTimesheet = document.getElementById('btn-show-timesheet');
  if (btnShowTimesheet) {
    btnShowTimesheet.addEventListener('click', () => {
      if (window.switchView) window.switchView('timesheet');
    });
  }

  // Payroll quick-action card — jump to the Payroll view
  const btnShowPayroll = document.getElementById('btn-show-payroll');
  if (btnShowPayroll) {
    btnShowPayroll.addEventListener('click', () => {
      state.pendingLoginTarget = 'payroll';
      if (window.switchView) window.switchView('payroll');
    });
  }
  if (btnCloseEditEmployees) {
    btnCloseEditEmployees.addEventListener('click', () => {
      if (modalEditEmployees) modalEditEmployees.classList.add('hidden');
    });
  }
  if (editEmployeesSearch) {
    editEmployeesSearch.addEventListener('input', (e) => renderEditEmployees(e.target.value));
  }
  if (editEmployeesBody) {
    editEmployeesBody.addEventListener('click', (e) => {
      const btn = e.target.closest('.btn-edit-emp');
      if (btn) {
        if (modalEditEmployees) modalEditEmployees.classList.add('hidden');
        openManageLogs(btn.dataset.id, btn.dataset.name, { detailsOnly: !btn.dataset.records });
      }
    });
  }

  // Create user
  const btnShowCreateUser = document.getElementById('btn-show-create-user');
  const modalCreateUser = document.getElementById('modal-create-user');
  const btnConfirmCreate = document.getElementById('btn-confirm-create');
  const btnCancelCreate = document.getElementById('btn-cancel-create');

  if (btnShowCreateUser)
    btnShowCreateUser.addEventListener('click', () => {
      if (modalCreateUser) modalCreateUser.classList.remove('hidden');
    });
  if (btnCancelCreate) {
    btnCancelCreate.addEventListener('click', () => {
      if (modalCreateUser) modalCreateUser.classList.add('hidden');
      [
        'new-user-first-name',
        'new-user-last-name',
        'new-user-login-name',
        'new-user-pin',
        'new-user-password',
      ].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
    });
  }

  document.querySelectorAll('input[name="new-user-role"]').forEach((radio) => {
    radio.addEventListener('change', (e) => {
      const pwd = document.getElementById('new-user-password');
      if (pwd) {
        if (e.target.value !== 'Employee') pwd.classList.remove('hidden');
        else {
          pwd.classList.add('hidden');
          pwd.value = '';
        }
      }
    });
  });

  if (btnConfirmCreate) {
    btnConfirmCreate.addEventListener('click', async () => {
      const firstName = document.getElementById('new-user-first-name')?.value.trim();
      const lastName = document.getElementById('new-user-last-name')?.value.trim();
      const name = document.getElementById('new-user-login-name')?.value.trim();
      const pin = document.getElementById('new-user-pin')?.value;
      const role = document.querySelector('input[name="new-user-role"]:checked')?.value;
      const password = document.getElementById('new-user-password')?.value;

      if (!firstName || !lastName || !name || !pin || pin.length !== 4) {
        showToast('Fill in all fields and enter a 4-digit PIN', 'error');
        return;
      }
      if (role !== 'Employee' && !password) {
        showToast('Management roles require a dashboard password', 'error');
        return;
      }

      try {
        const isSalaryNew = document.getElementById('new-user-is-salary')?.checked || false;
        const { error } = await window.supabaseClient.from('users').insert([
          {
            name,
            payroll_name: `${lastName}, ${firstName}`,
            pin,
            role,
            password: role !== 'Employee' ? password : null,
            is_approved: false,
            is_salary: isSalaryNew,
          },
        ]);
        if (error?.code === '23505') {
          showToast('PIN is already in use.', 'error');
          return;
        }
        if (error) throw error;

        showToast(`Account request for ${firstName} ${lastName} submitted for approval.`);
        [
          'new-user-first-name',
          'new-user-last-name',
          'new-user-login-name',
          'new-user-pin',
          'new-user-password',
        ].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.value = '';
        });
        const salaryCheckbox = document.getElementById('new-user-is-salary');
        if (salaryCheckbox) salaryCheckbox.checked = false;
        if (modalCreateUser) modalCreateUser.classList.add('hidden');
        loadTimesheets();
      } catch (err) {
        showToast(serverMessage(err, 'Failed to create user.'), 'error');
      }
    });
  }

  // Forgot password (manager)
  const btnForgotPwd = document.getElementById('btn-forgot-password');
  if (btnForgotPwd) {
    const modalForgotPwd = document.getElementById('modal-forgot-password');
    const forgotPwdName = document.getElementById('forgot-password-name');
    const forgotPwdNew = document.getElementById('forgot-password-new');
    const btnCancelPwdReset = document.getElementById('btn-cancel-password-reset');
    const btnSubmitPwdReset = document.getElementById('btn-submit-password-reset');

    btnForgotPwd.addEventListener('click', () => {
      if (modalForgotPwd) modalForgotPwd.classList.remove('hidden');
    });
    if (btnCancelPwdReset) {
      btnCancelPwdReset.addEventListener('click', () => {
        if (modalForgotPwd) modalForgotPwd.classList.add('hidden');
        if (forgotPwdName) forgotPwdName.value = '';
        if (forgotPwdNew) forgotPwdNew.value = '';
      });
    }
    if (btnSubmitPwdReset) {
      btnSubmitPwdReset.addEventListener('click', async () => {
        const name = forgotPwdName?.value.trim();
        const newPwd = forgotPwdNew?.value;
        if (!name || !newPwd) {
          showToast('Enter username and new password', 'error');
          return;
        }
        try {
          const result = await callServer('staff_request_reset', {
            p_kind: 'password',
            p_name: name,
            p_value: newPwd,
          });
          if (result === 'not_found' || result === 'too_many') {
            showToast(
              result === 'not_found'
                ? 'Username not found'
                : 'Too many requests. Try again in an hour.',
              'error',
            );
            return;
          }
          if (result !== 'ok') throw new Error(result);
          showToast('Password reset requested! Another manager must approve it.');
          if (modalForgotPwd) modalForgotPwd.classList.add('hidden');
          if (forgotPwdName) forgotPwdName.value = '';
          if (forgotPwdNew) forgotPwdNew.value = '';
        } catch (err) {
          showToast('Failed to request password reset.', 'error');
        }
      });
    }
  }

  // Open approvals modal
  const btnScrollApprovals = document.getElementById('btn-scroll-approvals');
  const modalApprovals = document.getElementById('modal-approvals');
  const btnCloseApprovals = document.getElementById('btn-close-approvals');

  if (btnScrollApprovals && modalApprovals) {
    btnScrollApprovals.addEventListener('click', () => {
      modalApprovals.classList.remove('hidden');
    });
  }
  if (btnCloseApprovals && modalApprovals) {
    btnCloseApprovals.addEventListener('click', () => {
      modalApprovals.classList.add('hidden');
    });
  }

  // Payroll download
  const btnDownloadPayroll = document.getElementById('btn-download-payroll');
  if (btnDownloadPayroll) {
    btnDownloadPayroll.addEventListener('click', async () => {
      try {
        showToast('Generating Payroll CSV...');
        const { data: usersData, error: uErr } = await window.supabaseClient
          .from('users')
          .select('id, name, is_salary');
        const { data: logsData, error: lErr } = await fetchAllRows(() =>
          window.supabaseClient
            .from('time_logs')
            .select('id, user_id, action, created_at, edited_by_manager')
            .order('created_at', { ascending: true })
            .order('id', { ascending: true }),
        );
        if (uErr || lErr) throw new Error('Fetch failed');

        const startOfWeek = getStartOfWeek().getTime();
        const startOfLastWeek = startOfWeek - 7 * 86400000;
        const empMap = {};
        usersData.forEach((u) => {
          empMap[u.id] = {
            name: u.name,
            thisWeekMs: 0,
            lastWeekMs: 0,
            status: 'OUT',
            lastIn: null,
            is_salary: u.is_salary || false,
            autoSweepWeek: 0,
          };
        });

        logsData.forEach((log) => {
          const emp = empMap[log.user_id];
          if (!emp) return;
          const time = new Date(log.created_at).getTime();
          if (
            (log.action === 'OUT' || log.action === 'CLOCK_OUT') &&
            log.edited_by_manager === SYSTEM_AUTO_SWEEP_LABEL &&
            time >= startOfWeek
          ) {
            emp.autoSweepWeek += 1;
          }
          if (log.action === 'IN' || log.action === 'END_LUNCH') {
            emp.status = 'IN';
            emp.lastIn = time;
          } else if (log.action === 'OUT' || log.action === 'START_LUNCH') {
            if (emp.status === 'IN' && emp.lastIn) {
              const d = time - emp.lastIn;
              if (emp.lastIn >= startOfWeek) emp.thisWeekMs += d;
              else if (emp.lastIn >= startOfLastWeek) emp.lastWeekMs += d;
            }
            emp.status = 'OUT';
            emp.lastIn = null;
          }
        });

        Object.values(empMap).forEach((emp) => {
          if (emp.status === 'IN' && emp.lastIn) {
            const d = Date.now() - emp.lastIn;
            if (emp.lastIn >= startOfWeek) emp.thisWeekMs += d;
            else if (emp.lastIn >= startOfLastWeek) emp.lastWeekMs += d;
          }
        });

        const { customPayrollFormat } = state;
        const startDate = new Date(startOfWeek);
        const endDate = new Date(startOfWeek + 6 * 86400000);
        const fmt = (d) =>
          `${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(-2)}`;
        let currentLabel = customPayrollFormat.current || `${fmt(startDate)} - ${fmt(endDate)}`;
        const nextS = new Date(startOfWeek + 7 * 86400000);
        const nextE = new Date(startOfWeek + 13 * 86400000);
        let nextLabel = customPayrollFormat.next || `${fmt(nextS)} - ${fmt(nextE)}`;

        let csv = `#,Employee Name,${currentLabel},${nextLabel},System Auto-Sweep Flags (week)\n`;
        let count = 1;
        Object.values(empMap).forEach((emp) => {
          const hrs = emp.thisWeekMs / 3600000;
          if (hrs === 0 && !emp.is_salary) return;
          const sweepFlag = emp.autoSweepWeek > 0 ? `AUTO_SWEEP x${emp.autoSweepWeek}` : '';
          csv += `"${count++}","${formatNameLastFirst(emp.name)}",${hrs.toFixed(2)},0.00,"${sweepFlag}"\n`;
        });

        const safe = currentLabel
          .replace(/[/\\]/g, '-')
          .replace(/\s*-\s*/g, '_')
          .replace(/\s+/g, '_')
          .replace(/[^a-zA-Z0-9_-]/g, '');
        downloadCsv(csv, `Payroll_Export_${safe}.csv`);
      } catch (err) {
        showToast('Error exporting payroll: ' + (err.message || ''), 'error');
      }
    });
  }
}

// --- PTO counter (Edit Employee panel) ---
const fmtMd = (d) => `${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(-2)}`;

function renderPtoCounter(summary, ptoDatesThisYear = [], adjustmentsThisYear = []) {
  const leftEl = document.getElementById('edit-employee-pto-left');
  const detailEl = document.getElementById('edit-employee-pto-used');
  const wrap = document.getElementById('edit-employee-pto-counter');
  if (!leftEl || !detailEl) return;
  if (!summary) {
    leftEl.textContent = '—';
    detailEl.textContent = 'PTO tracking is not set up on this database yet.';
    renderPtoDateChips([]);
    if (wrap) wrap.dataset.ready = 'false';
    return;
  }
  if (wrap) wrap.dataset.ready = 'true';
  leftEl.textContent = String(summary.left);
  leftEl.style.color = summary.left <= 0 ? 'var(--danger)' : 'var(--primary)';

  const lines = [];
  const plural = (n) => `${n} day${Math.abs(n) === 1 ? '' : 's'}`;
  const parts = [`${plural(summary.earned)} earned`];
  if (summary.adjusted) parts.push(`${summary.adjusted > 0 ? '+' : '−'}${plural(Math.abs(summary.adjusted))} by managers`);
  parts.push(`${plural(summary.used)} used`);
  lines.push(parts.join(' · '));
  lines.push(
    summary.hasStartDate
      ? `PTO year ${fmtMd(summary.start)} – ${fmtMd(new Date(summary.end.getTime() - 86400000))}`
      : `No start date — using ${summary.start.getFullYear()} with ${summary.earned} days. Add a start date to earn PTO from hire.`,
  );
  if (summary.nextGrant) {
    lines.push(
      summary.nextGrant.reset
        ? `Resets to ${summary.nextGrant.days} days on ${fmtMd(summary.nextGrant.date)}`
        : `+${summary.nextGrant.days} days on ${fmtMd(summary.nextGrant.date)}`,
    );
  }
  renderPtoDateChips(ptoDatesThisYear);
  if (adjustmentsThisYear.length) {
    lines.push(
      'Adjustments: ' +
        adjustmentsThisYear
          .map((a) => {
            const when = fmtMd(new Date(a.created_at));
            const n = Number(a.days);
            return `${n > 0 ? '+' : '−'}${Math.abs(n)} (${when}${a.reason ? `, ${a.reason}` : ''})`;
          })
          .join('; '),
    );
  }
  detailEl.innerHTML = lines
    .map((l) =>
      `<div>${String(l).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</div>`,
    )
    .join('');
}

// One chip per PTO day in this PTO year, each with ✕ to give the day back.
// Accepts rows ({ id, pto_date, schedule_id, time_off_request_id }) or plain
// date strings (shown without a ✕ until fresh rows load).
function renderPtoDateChips(rows) {
  const box = document.getElementById('edit-employee-pto-dates');
  if (!box) return;
  box.innerHTML = '';
  if (!rows.length) {
    box.innerHTML = '<span style="font-size:0.8rem;color:var(--text-muted);">No PTO days taken this PTO year.</span>';
    return;
  }
  rows.forEach((row) => {
    const r = typeof row === 'string' ? { pto_date: row } : row;
    const dt = parseLocalDate(r.pto_date);
    const chip = document.createElement('span');
    chip.className = 'pto-date-chip';
    chip.textContent = dt
      ? dt.toLocaleDateString('en-US', { weekday: 'short', month: 'numeric', day: 'numeric' })
      : r.pto_date;
    chip.title = r.time_off_request_id ? 'From an approved PTO request' : r.schedule_id ? 'From the schedule' : 'Added by a manager';
    if (r.id) {
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'pto-date-remove';
      x.textContent = '✕';
      x.title = 'Remove this PTO day (gives the day back)';
      x.dataset.id = r.id;
      x.dataset.date = r.pto_date;
      x.dataset.source = r.time_off_request_id ? 'request' : r.schedule_id ? 'schedule' : 'manager';
      chip.appendChild(x);
    }
    box.appendChild(chip);
  });
}

// Fresh PTO standing for one employee (start date, PTO days, adjustments).
async function loadPtoForCounter(userId) {
  const since = toDateKey(new Date(Date.now() - 370 * 86400000));
  const [hireRes, daysRes, adjRes] = await Promise.all([
    window.supabaseClient.from('users').select('hire_date').eq('id', userId).single(),
    window.supabaseClient
      .from('pto_days')
      .select('id, pto_date, schedule_id, time_off_request_id')
      .eq('user_id', userId)
      .gte('pto_date', since)
      .order('pto_date', { ascending: true }),
    window.supabaseClient
      .from('pto_adjustments')
      .select('days, reason, created_at')
      .eq('user_id', userId)
      .gte('created_at', new Date(Date.now() - 370 * 86400000).toISOString())
      .order('created_at', { ascending: true }),
  ]);
  // The modal may have moved on to another employee while this loaded.
  if (state.selectedEmployeeForLogs !== userId) return;
  if (hireRes.error || daysRes.error || adjRes.error) {
    renderPtoCounter(null);
    return;
  }
  const hireDate = hireRes.data ? hireRes.data.hire_date : null;
  const ptoRows = daysRes.data || [];
  const ptoDates = ptoRows.map((r) => r.pto_date);
  const adjustments = adjRes.data || [];
  const summary = getPtoSummary({ hireDate, ptoDates, adjustments });
  const emp = state.employeeMap[userId];
  if (emp) Object.assign(emp, { hire_date: hireDate, ptoDates, ptoAdjustments: adjustments, pto: summary });
  const inYear = (t) => t >= summary.start.getTime() && t < summary.end.getTime();
  renderPtoCounter(
    summary,
    ptoRows.filter((r) => inYear(parseLocalDate(r.pto_date).getTime())),
    adjustments.filter((a) => inYear(new Date(a.created_at).getTime())),
  );
}

async function adjustPto(direction) {
  const userId = state.selectedEmployeeForLogs;
  if (!userId) return;
  const amountEl = document.getElementById('edit-employee-pto-adjust-days');
  const reasonEl = document.getElementById('edit-employee-pto-adjust-reason');
  const amount = parseInt(amountEl?.value, 10);
  if (!Number.isInteger(amount) || amount <= 0) {
    showToast('Enter how many days to add or remove', 'error');
    return;
  }
  const days = direction * amount;
  const reason = reasonEl?.value.trim() || null;
  const { error } = await window.supabaseClient.from('pto_adjustments').insert([
    { user_id: userId, days, reason, adjusted_by: managerName() },
  ]);
  if (error) {
    showToast('Could not save the PTO change.', 'error');
    return;
  }
  showToast(`${days > 0 ? 'Added' : 'Removed'} ${Math.abs(days)} PTO day${Math.abs(days) === 1 ? '' : 's'}`);
  if (reasonEl) reasonEl.value = '';
  if (amountEl) amountEl.value = '1';
  await loadPtoForCounter(userId);
  loadTimesheets();
}
document.getElementById('btn-pto-add')?.addEventListener('click', () => adjustPto(1));

// Mark one specific day as PTO for the employee being edited.
async function addPtoDate() {
  const userId = state.selectedEmployeeForLogs;
  const dateEl = document.getElementById('edit-employee-pto-date');
  const date = dateEl?.value;
  if (!userId) return;
  if (!date || !parseLocalDate(date)) {
    showToast('Pick the day to mark as PTO', 'error');
    return;
  }
  const emp = state.employeeMap[userId];
  if (emp && emp.pto && emp.pto.left <= 0) {
    const ok = await confirmAppDialog({
      title: 'No PTO Left',
      message: `${emp.name || 'This employee'} has ${emp.pto.left} PTO days left. Add this PTO day anyway?`,
      confirmLabel: 'Add Anyway',
      tone: 'primary',
    });
    if (!ok) return;
  }
  const { error } = await window.supabaseClient.from('pto_days').insert([{ user_id: userId, pto_date: date }]);
  if (error) {
    showToast(
      error.code === '23505' ? 'That day is already marked as PTO.' : 'Could not add the PTO day.',
      'error',
    );
    return;
  }
  showToast(`PTO day added for ${parseLocalDate(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`);
  if (dateEl) dateEl.value = '';
  await loadPtoForCounter(userId);
  loadTimesheets();
}
document.getElementById('btn-pto-add-date')?.addEventListener('click', addPtoDate);

// ✕ on a PTO day: delete it so the day goes back to the employee.
document.getElementById('edit-employee-pto-dates')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('.pto-date-remove');
  if (!btn) return;
  const userId = state.selectedEmployeeForLogs;
  const dt = parseLocalDate(btn.dataset.date);
  const label = dt ? dt.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : btn.dataset.date;
  const note =
    btn.dataset.source === 'schedule'
      ? ' It is still typed as PTO on the schedule, so change that cell too or it comes back the next time the schedule is saved.'
      : '';
  const ok = await confirmAppDialog({
    title: 'Remove PTO Day',
    message: `Remove PTO on ${label}? The day goes back to their PTO balance.${note}`,
    confirmLabel: 'Remove',
    tone: 'danger',
  });
  if (!ok) return;
  const { error } = await window.supabaseClient.from('pto_days').delete().eq('id', btn.dataset.id);
  if (error) {
    showToast('Could not remove the PTO day.', 'error');
    return;
  }
  showToast(`PTO removed for ${label}`);
  if (userId) await loadPtoForCounter(userId);
  loadTimesheets();
});
document.getElementById('btn-pto-remove')?.addEventListener('click', () => adjustPto(-1));

function openFullPhoto(src) {
  const modal = document.getElementById('modal-view-photo');
  const fullImg = document.getElementById('full-size-photo');
  if (modal && fullImg) {
    ensureModalTopLevel(modal);
    fullImg.src = src;
    modal.classList.remove('hidden');
  }
}

export async function openManageLogs(userId, userName, options = {}) {
  const { detailsOnly = false } = options;
  state.selectedEmployeeForLogs = userId;
  const emp = state.employeeMap[userId];
  document
    .getElementById('btn-delete-employee')
    ?.classList.toggle('hidden', !!(emp && emp.removed_at));

  ['edit-employee-login-name', 'edit-employee-pay-rate'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.value = emp ? (id === 'edit-employee-pay-rate' ? emp.pay_rate : emp.name) : '';
  });
  const salaryEl = document.getElementById('edit-employee-is-salary');
  if (salaryEl) salaryEl.checked = emp ? emp.is_salary : false;
  const taxEl = document.getElementById('edit-employee-tax-status');
  if (taxEl) taxEl.value = emp ? emp.tax_status || '' : '';
  const roleEl = document.getElementById('edit-employee-role');
  if (roleEl) roleEl.value = emp ? emp.role || 'Employee' : 'Employee';
  const hireEl = document.getElementById('edit-employee-hire-date');
  if (hireEl) {
    hireEl.value = (emp && emp.hire_date) || '';
    hireEl.dataset.original = hireEl.value;
  }
  renderPtoCounter(emp ? emp.pto : null);
  loadPtoForCounter(userId);
  const pwdInput = document.getElementById('edit-employee-password');
  if (pwdInput) pwdInput.value = '';
  toggleEditEmployeePassword();
  const pinInput = document.getElementById('edit-employee-pin');
  if (pinInput) pinInput.value = '';
  document
    .getElementById('edit-employee-pin-wrap')
    ?.classList.toggle('hidden', !!(emp && emp.removed_at));
  hideCurrentPin();
  document
    .getElementById('edit-employee-current-pin-wrap')
    ?.classList.toggle(
      'hidden',
      !!(emp && emp.removed_at) || !PIN_VIEW_ROLES.includes(state.currentManagerRole),
    );

  const firstEl = document.getElementById('edit-employee-first-name');
  const lastEl = document.getElementById('edit-employee-last-name');
  if (emp && emp.payroll_name && emp.payroll_name.includes(', ')) {
    const [last, first] = emp.payroll_name.split(', ');
    if (lastEl) lastEl.value = last || '';
    if (firstEl) firstEl.value = first || '';
  } else {
    if (firstEl) firstEl.value = emp ? emp.name : '';
    if (lastEl) lastEl.value = '';
  }

  // In details-only mode (Manager tab → Edit Employees) hide the time-log sections;
  // the full log management stays on the Timesheet tab's Manage button.
  const manualPunchSection = document.getElementById('manage-manual-punch-section');
  const logsTableSection = document.getElementById('manage-logs-table-section');
  if (manualPunchSection) manualPunchSection.classList.toggle('hidden', detailsOnly);
  if (logsTableSection) logsTableSection.classList.toggle('hidden', detailsOnly);

  const manageLogsTitle = document.getElementById('manage-logs-title');
  const modalManageLogs = document.getElementById('modal-manage-logs');
  if (manageLogsTitle)
    manageLogsTitle.textContent = detailsOnly
      ? `Edit Employee: ${userName}`
      : `Manage Logs: ${userName}`;
  if (modalManageLogs) {
    ensureModalTopLevel(modalManageLogs);
    modalManageLogs.classList.remove('hidden');
  }

  if (!detailsOnly) await loadEmployeeLogs();
}
window.openManageLogs = openManageLogs;

// Photo viewer
document.getElementById('btn-close-photo')?.addEventListener('click', () => {
  document.getElementById('modal-view-photo')?.classList.add('hidden');
});
