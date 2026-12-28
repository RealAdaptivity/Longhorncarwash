const SUPABASE_URL = 'https://pbgatghmutejbsmcedsw.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_WwJQsA6iuQcMiCP6vZWMgw_71wB5smo';

// The key above is public. What a request may see or change depends on the
// signed-in person's token, which is added here (set up in modules/session.js).
window.supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  global: {
    fetch: (url, options = {}) => {
      const headers = new Headers(options.headers);
      const token = window.lcwStaffToken && window.lcwStaffToken();
      if (token && !headers.has('x-staff-token')) headers.set('x-staff-token', token);
      return fetch(url, { ...options, headers });
    },
  },
});
