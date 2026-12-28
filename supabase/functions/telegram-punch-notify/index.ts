import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  SYSTEM_AUTO_SWEEP_LABEL,
  TZ,
  findShiftForUser,
  parseShift,
  formatShiftMins,
} from '../_shared/schedule.mjs';
import { notifyManagers } from '../_shared/push.mjs';
import {
  assertWebhookSecret,
  getTelegramBotToken,
  getTelegramChatId,
} from '../_shared/secrets.mjs';

const LATE_MINUTES = 5;
const CLOCK_IN_ACTIONS = ['IN', 'CLOCK_IN'];
const CLOCK_OUT_ACTIONS = ['OUT', 'CLOCK_OUT'];

/** Minutes after midnight, Chicago time. */
function chicagoMinutes(d: Date) {
  const [h, m] = d
    .toLocaleTimeString('en-US', { timeZone: TZ, hour12: false, hour: '2-digit', minute: '2-digit' })
    .split(':')
    .map(Number);
  return (h % 24) * 60 + m;
}

const ACTION_LABELS: Record<string, string> = {
  IN: 'clocked IN',
  CLOCK_IN: 'clocked IN',
  OUT: 'clocked OUT',
  CLOCK_OUT: 'clocked OUT',
  START_LUNCH: 'started LUNCH',
  END_LUNCH: 'returned from LUNCH',
};

Deno.serve(async (req: Request) => {
  if (!assertWebhookSecret(req)) {
    return new Response('Unauthorized', { status: 401 });
  }

  try {
    const body = await req.json();
    // DB webhooks may send { record: {...} } or a flat punch payload.
    const record = body?.record ?? body;
    const user_id = record?.user_id ?? body?.user_id;
    const action = record?.action ?? body?.action;
    const created_at = record?.created_at ?? body?.created_at;
    const punchId = record?.id ?? body?.id;
    const editedFromBody = record?.edited_by_manager ?? body?.edited_by_manager;

    if (!ACTION_LABELS[action]) {
      return new Response('Skipped', { status: 200 });
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: user } = await supabase
      .from('users')
      .select('name')
      .eq('id', user_id)
      .single();

    const name = user?.name ?? 'Unknown Employee';
    const punchDate = new Date(created_at ?? new Date().toISOString());

    let editedBy = editedFromBody ?? null;
    let stampIso = created_at ?? punchDate.toISOString();

    // Prefer lookup by id (stable); fall back to user/action/created_at.
    if (punchId) {
      const { data: punch } = await supabase
        .from('time_logs')
        .select('edited_by_manager, created_at')
        .eq('id', punchId)
        .maybeSingle();
      if (punch) {
        editedBy = punch.edited_by_manager ?? editedBy;
        stampIso = punch.created_at ?? stampIso;
      }
    } else if (editedBy == null && user_id && created_at) {
      const { data: punch } = await supabase
        .from('time_logs')
        .select('edited_by_manager, created_at')
        .eq('user_id', user_id)
        .eq('action', action)
        .eq('created_at', created_at)
        .limit(1)
        .maybeSingle();
      if (punch) {
        editedBy = punch.edited_by_manager;
        stampIso = punch.created_at ?? stampIso;
      }
    }

    const isAutoSweep =
      (action === 'OUT' || action === 'CLOCK_OUT') &&
      editedBy === SYSTEM_AUTO_SWEEP_LABEL;

    // Stale backdated auto-sweep: employee already punched IN after this OUT
    // stamp (e.g. 8am System Auto-Sweep while they clocked in at 11am). Don't
    // spam Telegram as if they just clocked out.
    if (isAutoSweep && user_id) {
      const { data: laterIn } = await supabase
        .from('time_logs')
        .select('id')
        .eq('user_id', user_id)
        .in('action', ['IN', 'CLOCK_IN'])
        .gt('created_at', stampIso)
        .limit(1);
      if (laterIn?.length) {
        return new Response('Skipped stale auto-sweep', { status: 200 });
      }
    }

    const stampDate = new Date(stampIso);
    const time = stampDate.toLocaleTimeString('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZone: TZ,
    });

    const dateLabel = stampDate.toLocaleDateString('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      timeZone: TZ,
    });

    const message = isAutoSweep
      ? `${name} was auto clocked OUT at ${time} on ${dateLabel} (${SYSTEM_AUTO_SWEEP_LABEL})`
      : `${name} ${ACTION_LABELS[action]} at ${time} on ${dateLabel}`;

    // Push to management's phones for clock-ins and clock-outs. A clock-in
    // 5+ minutes after the scheduled start is flagged as late.
    if (CLOCK_IN_ACTIONS.includes(action) || CLOCK_OUT_ACTIONS.includes(action)) {
      let pushBody = message;
      let late = false;
      if (CLOCK_IN_ACTIONS.includes(action) && name !== 'Unknown Employee') {
        const { data: scheds } = await supabase
          .from('schedules')
          .select('content')
          .neq('status', 'pending')
          .order('created_at', { ascending: false })
          .limit(10);
        const shift = parseShift(findShiftForUser(scheds ?? [], name, stampDate, TZ));
        // Only the first clock-in of the day can be late; coming back after
        // clocking out mid-shift is not.
        const { data: earlierIns } = await supabase
          .from('time_logs')
          .select('created_at')
          .eq('user_id', user_id)
          .in('action', CLOCK_IN_ACTIONS)
          .gte('created_at', new Date(stampDate.getTime() - 24 * 3600000).toISOString())
          .lt('created_at', stampIso);
        const chicagoDay = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: TZ });
        const firstInToday = !(earlierIns ?? []).some(
          (l: { created_at: string }) =>
            chicagoDay(new Date(l.created_at)) === chicagoDay(stampDate),
        );
        if (shift && firstInToday) {
          const minsLate = chicagoMinutes(stampDate) - shift.s;
          if (minsLate >= LATE_MINUTES && minsLate < 12 * 60) {
            late = true;
            pushBody = `${message} — ${minsLate} min late (shift started ${formatShiftMins(shift.s)})`;
          }
        }
      }
      await notifyManagers(
        supabase,
        late ? 'Late clock-in' : CLOCK_IN_ACTIONS.includes(action) ? 'Clock-in' : 'Clock-out',
        pushBody,
        { type: late ? 'late_clock_in' : 'punch', action },
      );
    }

    const res = await fetch(`https://api.telegram.org/bot${getTelegramBotToken()}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: getTelegramChatId(), text: message }),
    });

    if (!res.ok) {
      const err = await res.text();
      console.error('Telegram error:', err);
      return new Response('Telegram error', { status: 500 });
    }

    return new Response('OK', { status: 200 });
  } catch (err) {
    console.error('Function error:', err);
    return new Response('Internal error', { status: 500 });
  }
});
