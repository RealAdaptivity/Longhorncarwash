-- Push PTO / time-off requests and clock-in change (missed punch) requests to
-- management's phones via the manager-request-notify edge function.

CREATE OR REPLACE FUNCTION public.notify_managers_of_request()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  secret text;
BEGIN
  BEGIN
    secret := nullif(current_setting('app.settings.webhook_secret', true), '');
  EXCEPTION WHEN others THEN
    secret := NULL;
  END;
  IF secret IS NULL THEN
    secret := 'lcw-punch-notify-2026';
  END IF;

  PERFORM net.http_post(
    url := 'https://pbgatghmutejbsmcedsw.supabase.co/functions/v1/manager-request-notify',
    body := jsonb_build_object('table', TG_TABLE_NAME, 'record', to_jsonb(NEW)),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-webhook-secret', secret
    )
  );
  RETURN NEW;
EXCEPTION WHEN others THEN
  -- A failed notification must never block the employee's request.
  RAISE WARNING 'notify_managers_of_request failed: %', SQLERRM;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.notify_managers_of_request() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS time_off_requests_notify_managers ON public.time_off_requests;
CREATE TRIGGER time_off_requests_notify_managers
  AFTER INSERT ON public.time_off_requests
  FOR EACH ROW EXECUTE FUNCTION public.notify_managers_of_request();

DROP TRIGGER IF EXISTS missed_punch_requests_notify_managers ON public.missed_punch_requests;
CREATE TRIGGER missed_punch_requests_notify_managers
  AFTER INSERT ON public.missed_punch_requests
  FOR EACH ROW EXECUTE FUNCTION public.notify_managers_of_request();
