-- Replace the shared alert code. The old one was written in this public
-- repository, so anyone could have sent fake alerts with it.
--
-- The new one is made here, inside the database, and kept in Supabase Vault. It
-- is never written in code: the database sends it with each call, and the edge
-- functions ask the database whether it is right (check_alert_secret).
--
-- Deploy the edge functions that call check_alert_secret before running this,
-- or alerts stop until they are deployed.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'alert_secret') THEN
    PERFORM vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'alert_secret',
      'Sent by the database with every call to the alert functions');
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.check_alert_secret(p_secret text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM vault.decrypted_secrets
    WHERE name = 'alert_secret' AND decrypted_secret = p_secret
  );
$$;
REVOKE ALL ON FUNCTION public.check_alert_secret(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_alert_secret(text) TO service_role;

-- The one place that calls an alert function.
CREATE OR REPLACE FUNCTION private.call_alert(p_function text, p_body jsonb DEFAULT '{}'::jsonb)
RETURNS bigint LANGUAGE sql VOLATILE SET search_path = '' AS $$
  SELECT net.http_post(
    url := 'https://pbgatghmutejbsmcedsw.supabase.co/functions/v1/' || p_function,
    body := p_body,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-webhook-secret',
      (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'alert_secret')
    ),
    timeout_milliseconds := 30000
  );
$$;
REVOKE ALL ON FUNCTION private.call_alert(text, jsonb) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.invoke_auto_sweep() RETURNS bigint
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  SELECT private.call_alert('auto-sweep');
$$;

CREATE OR REPLACE FUNCTION public.invoke_still_clocked_in_close_check() RETURNS bigint
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  SELECT private.call_alert('still-clocked-in-close-check');
$$;

CREATE OR REPLACE FUNCTION public.notify_managers_of_request() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM private.call_alert('manager-request-notify',
    jsonb_build_object('table', TG_TABLE_NAME, 'record', to_jsonb(NEW)));
  RETURN NEW;
EXCEPTION WHEN others THEN
  -- A failed notification must never block the employee's request.
  RAISE WARNING 'notify_managers_of_request failed: %', SQLERRM;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.notify_telegram_on_punch() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM private.call_alert('telegram-punch-notify', jsonb_build_object(
    'id', NEW.id::text,
    'user_id', NEW.user_id::text,
    'action', NEW.action,
    'created_at', coalesce(NEW.created_at, now())::text
  ));
  RETURN NEW;
EXCEPTION WHEN others THEN
  -- A failed alert must never stop someone from clocking in or out.
  RAISE WARNING 'notify_telegram_on_punch failed: %', SQLERRM;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.invoke_auto_sweep(), public.invoke_still_clocked_in_close_check(),
  public.notify_managers_of_request(), public.notify_telegram_on_punch() FROM PUBLIC, anon, authenticated;

-- Timed jobs. The two daily ones run at both UTC hours that can be the right
-- Chicago hour, and only the right one sends, so daylight saving doesn't move them.
SELECT cron.schedule('attendance-check', '*/5 * * * *', $$SELECT private.call_alert('attendance-check');$$);
SELECT cron.schedule('shift-reminder', '*/5 * * * *', $$SELECT private.call_alert('shift-reminder');$$);
SELECT cron.schedule('eod-summary', '0 2,3 * * *',
  $$SELECT private.call_alert('eod-summary') WHERE extract(hour FROM now() AT TIME ZONE 'America/Chicago') = 21;$$);
SELECT cron.schedule('overtime-check', '0 16,17 * * *',
  $$SELECT private.call_alert('overtime-check') WHERE extract(hour FROM now() AT TIME ZONE 'America/Chicago') = 11;$$);
