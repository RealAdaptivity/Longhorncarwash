import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { TZ, findShiftForUser, formatShiftMins, parseShift } from '../_shared/schedule.mjs';
import { assertWebhookSecret } from '../_shared/secrets.mjs';

// Remind an employee's phone when their shift starts within this many minutes.
const LEAD_MIN = 60;

Deno.serve(async (req: Request) => {
  if (!(await assertWebhookSecret(req))) return new Response('Unauthorized', { status: 401 });

  const sb = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );
  try {
    const now = new Date();
    const date = now.toLocaleDateString('en-CA', { timeZone: TZ });
    const [h, m] = now
      .toLocaleTimeString('en-US', { timeZone: TZ, hour12: false, hour: '2-digit', minute: '2-digit' })
      .split(':')
      .map(Number);
    const mins = (h % 24) * 60 + m;

    const { data: scheds } = await sb
      .from('schedules')
      .select('content')
      .neq('status', 'pending')
      .order('created_at', { ascending: false })
      .limit(10);
    if (!scheds?.length) return new Response('No schedules', { status: 200 });

    const { data: users } = await sb
      .from('users')
      .select('id,name,push_token')
      .eq('is_approved', true)
      .not('push_token', 'is', null);
    if (!users?.length) return new Response('No phones', { status: 200 });

    // Skip anyone already reminded for today's shift.
    const { data: sent } = await sb
      .from('notifications_sent')
      .select('user_id')
      .eq('shift_date', date)
      .eq('notification_type', 'shift_reminder');
    const reminded = new Set((sent ?? []).map((n: { user_id: string }) => n.user_id));

    const messages = [];
    const toRecord = [];
    for (const user of users) {
      if (reminded.has(user.id)) continue;
      const shift = parseShift(findShiftForUser(scheds, user.name, now, TZ));
      if (!shift) continue;
      const untilStart = shift.s - mins;
      if (untilStart <= 0 || untilStart > LEAD_MIN) continue;
      const start = formatShiftMins(shift.s);
      messages.push({
        to: user.push_token,
        sound: 'default',
        title: '⏰ Shift Reminder',
        body: `Your shift starts at ${start} today.`,
        data: { type: 'shift_reminder', start },
      });
      toRecord.push({ user_id: user.id, notification_type: 'shift_reminder', shift_date: date });
    }

    if (messages.length) {
      const res = await fetch('https://exp.host/--/api/v2/push/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(messages),
      });
      // Not marked as sent, so the next run tries again.
      if (!res.ok) {
        console.error('Expo push failed:', res.status, await res.text());
        return new Response('Push error', { status: 500 });
      }
      await sb.from('notifications_sent').insert(toRecord);
    }
    return new Response(`Reminders sent: ${messages.length}`, { status: 200 });
  } catch (err) {
    console.error(err);
    return new Response('Error', { status: 500 });
  }
});
