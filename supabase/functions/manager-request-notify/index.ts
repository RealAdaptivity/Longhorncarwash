import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { TZ } from '../_shared/schedule.mjs';
import { assertWebhookSecret } from '../_shared/secrets.mjs';
import { notifyManagers } from '../_shared/push.mjs';

// Called by database triggers when an employee submits a PTO / time-off
// request or a clock-in change (missed punch) request. Pushes the request to
// management's phones.

function shortDate(dateStr: string) {
  return new Date(`${dateStr}T12:00:00`).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

Deno.serve(async (req: Request) => {
  if (!(await assertWebhookSecret(req))) {
    return new Response('Unauthorized', { status: 401 });
  }
  try {
    const { table, record } = await req.json();
    if (!record) return new Response('No record', { status: 200 });
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    let name = record.employee_name ?? null;
    if (!name && record.user_id) {
      const { data: user } = await supabase
        .from('users')
        .select('name')
        .eq('id', record.user_id)
        .maybeSingle();
      name = user?.name ?? null;
    }
    name = name ?? 'An employee';

    let title: string;
    let body: string;
    if (table === 'time_off_requests') {
      const isPto = record.request_type === 'PTO';
      const range =
        record.start_date === record.end_date || !record.end_date
          ? shortDate(record.start_date)
          : `${shortDate(record.start_date)} – ${shortDate(record.end_date)}`;
      const kind = isPto && record.pto_reason && record.pto_reason !== 'Planned' ? ` (${record.pto_reason})` : '';
      title = isPto ? 'PTO request' : 'Time off request';
      body = `${name} requested ${isPto ? 'PTO' : 'time off'}${kind}: ${range}`;
      if (record.reason) body += ` — "${record.reason}"`;
    } else if (table === 'missed_punch_requests') {
      const when = new Date(record.punch_at);
      const time = when.toLocaleTimeString('en-US', {
        hour: 'numeric',
        minute: '2-digit',
        timeZone: TZ,
      });
      const day = when.toLocaleDateString('en-US', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        timeZone: TZ,
      });
      const labels: Record<string, string> = {
        IN: 'clock-in',
        CLOCK_IN: 'clock-in',
        OUT: 'clock-out',
        CLOCK_OUT: 'clock-out',
        START_LUNCH: 'start-lunch',
        END_LUNCH: 'end-lunch',
      };
      const label = labels[record.action] ?? 'missed';
      title = 'Clock-in change request';
      body = `${name} asked to add a ${label} punch at ${time} on ${day}`;
      if (record.reason) body += ` — "${record.reason}"`;
    } else {
      return new Response('Skipped', { status: 200 });
    }

    const sent = await notifyManagers(supabase, title, body, { type: table });
    return new Response(JSON.stringify({ sent }), { status: 200 });
  } catch (err) {
    console.error('manager-request-notify error', err);
    return new Response('Internal error', { status: 500 });
  }
});
