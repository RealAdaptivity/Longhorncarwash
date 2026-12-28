// Push notifications to management (Assistant Site Manager, Site Manager,
// Admin) through the Expo push service, using the tokens the mobile app saves
// in users.push_token. Only phones with the app installed and notifications
// allowed receive them.

export const MANAGER_NOTIFY_ROLES = ['Assistant Site Manager', 'Site Manager', 'Admin'];

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

/**
 * Send one notification to every approved manager with a push token.
 * Never throws: a failed push must not break the caller (punch alerts, cron).
 * Returns how many phones it was sent to.
 */
export async function notifyManagers(supabase, title, body, data = {}) {
  try {
    const { data: managers, error } = await supabase
      .from('users')
      .select('push_token')
      .eq('is_approved', true)
      .in('role', MANAGER_NOTIFY_ROLES)
      .not('push_token', 'is', null);
    if (error) {
      console.error('notifyManagers: could not load managers', error);
      return 0;
    }
    const tokens = [...new Set((managers ?? []).map((m) => m.push_token).filter(Boolean))];
    if (!tokens.length) return 0;
    const res = await fetch(EXPO_PUSH_URL, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(
        tokens.map((to) => ({ to, sound: 'default', title, body, data: { ...data, audience: 'managers' } })),
      ),
    });
    if (!res.ok) {
      console.error('notifyManagers: Expo push failed', res.status, await res.text());
      return 0;
    }
    return tokens.length;
  } catch (err) {
    console.error('notifyManagers failed', err);
    return 0;
  }
}
