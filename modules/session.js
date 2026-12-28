// Signing in. The server checks the PIN or password and returns a token; the
// database uses that token to decide what each request may see or change
// (supabase/migrations/20261229_staff_sessions.sql).
import { state } from './utils.js';

function savedUser() {
  try {
    return JSON.parse(localStorage.getItem('lcw_web_user') || 'null');
  } catch {
    return null;
  }
}

// A manager signed in with a password counts first, then whoever has the
// employee dashboard open, then whoever is on the time clock.
export function activeToken() {
  return (
    state.currentManager?.token ||
    state.currentPortalEmployee?.token ||
    state.currentUser?.token ||
    savedUser()?.token ||
    null
  );
}
window.lcwStaffToken = activeToken;

/** Call a database function, as the owner of `token` when one is given. */
export async function callServer(fn, args = {}, token = null) {
  let request = window.supabaseClient.rpc(fn, args);
  if (token) request = request.setHeader('x-staff-token', token);
  const { data, error } = await request;
  if (error) throw error;
  return data;
}

const LOGIN_ERRORS = {
  too_many: 'Too many wrong tries. Wait 10 minutes and try again.',
  not_approved: 'Account not approved. Contact a manager.',
  invalid_code: 'Invalid 2-Step PIN',
};

function loginResult(result, invalidMessage) {
  if (result?.token) return { user: { ...result.user, token: result.token } };
  if (result?.needs_code) return { needsCode: true };
  return { error: LOGIN_ERRORS[result?.error] || invalidMessage };
}

/** → { user } or { error }. Throws if the server can't be reached. */
export async function loginWithPin(pin, name = null) {
  const args = name ? { p_pin: pin, p_name: name } : { p_pin: pin };
  return loginResult(
    await callServer('staff_login_pin', args),
    name ? 'Invalid Name or PIN' : 'Invalid PIN',
  );
}

/** → { user }, { needsCode: true } or { error }. */
export async function loginWithPassword(name, password, code = null) {
  const args = { p_name: name, p_password: password };
  if (code) args.p_code = code;
  return loginResult(await callServer('staff_login_password', args), 'Invalid credentials');
}

/** The person as they are now, or null when the sign-in is no longer good. */
export async function fetchMe(token) {
  const me = await callServer('staff_me', {}, token);
  return me ? { ...me, token } : null;
}

/** End a sign-in on the server. Keeps it while offline punches still need it. */
export function endSession(token) {
  if (!token) return;
  try {
    const queued = JSON.parse(localStorage.getItem('offlineLogs') || '[]');
    if (queued.some((punch) => punch.token === token)) return;
  } catch {
    /* unreadable queue: nothing to keep the sign-in for */
  }
  callServer('staff_logout', {}, token).catch(() => {});
}

/** Approved co-workers: [{ id, name, role, avatar, is_clocked_in }], by name. */
export async function fetchDirectory() {
  return (await callServer('staff_directory')) || [];
}

// The phone app hands over its notification address, which is saved for whoever
// is signed in on that phone.
window.lcwSavePushToken = async (pushToken) => {
  const user = savedUser();
  if (!user?.token) return;
  try {
    await callServer('staff_set_push_token', { p_token: pushToken }, user.token);
    window.ReactNativeWebView?.postMessage(
      JSON.stringify({ type: 'push_token_saved', userId: user.id }),
    );
  } catch (e) {
    console.error('Could not save the notification address:', e);
  }
};
