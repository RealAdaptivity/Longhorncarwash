-- PTO earned from the start date, manager adjustments, and PTO requests.
--
-- * users.hire_date — the employee's start date. PTO is earned from it:
--   5 days after 90 days, 5 more after 6 months, then back to 10 on every
--   hire anniversary (see getPtoPeriod in modules/utils.js). This replaces the
--   flat users.pto_days_per_year allowance from 20261219_add_pto.sql.
-- * public.pto_adjustments — days a manager adds (+) or takes away (−); they
--   count toward the PTO year they were made in.
-- * time_off_requests.request_type — 'PTO' (paid, uses PTO days) or
--   'Time Off' (unpaid). Approving a PTO request records each day of it in
--   pto_days (via the trigger below), so it shows on the counter and as
--   "PTO USED" on payroll exports. Un-approving or deleting it gives them back.

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS hire_date date;

ALTER TABLE public.users
  DROP COLUMN IF EXISTS pto_days_per_year;

CREATE TABLE IF NOT EXISTS public.pto_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  days integer NOT NULL CHECK (days <> 0),
  reason text,
  adjusted_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS pto_adjustments_user_id_created_at_idx
  ON public.pto_adjustments (user_id, created_at);

ALTER TABLE public.pto_adjustments ENABLE ROW LEVEL SECURITY;

-- Matches the app's current anon-key access model (see docs/auth-redesign.md).
DROP POLICY IF EXISTS "Allow all access" ON public.pto_adjustments;
CREATE POLICY "Allow all access" ON public.pto_adjustments
  FOR ALL USING (true) WITH CHECK (true);

ALTER TABLE public.time_off_requests
  ADD COLUMN IF NOT EXISTS request_type text NOT NULL DEFAULT 'Time Off';

ALTER TABLE public.time_off_requests
  DROP CONSTRAINT IF EXISTS time_off_requests_request_type_check;
ALTER TABLE public.time_off_requests
  ADD CONSTRAINT time_off_requests_request_type_check
  CHECK (request_type IN ('PTO', 'Time Off'));

-- PTO days that came from an approved request (null = set on the schedule).
-- Saving a schedule only replaces schedule PTO, never request PTO.
ALTER TABLE public.pto_days
  ADD COLUMN IF NOT EXISTS time_off_request_id uuid
  REFERENCES public.time_off_requests (id) ON DELETE CASCADE;

CREATE OR REPLACE FUNCTION public.sync_pto_days_from_time_off()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- Drop what this request recorded before; re-add it if it's an approved
  -- PTO request. Days already marked PTO on the schedule are left as they are.
  DELETE FROM public.pto_days WHERE time_off_request_id = NEW.id;

  -- Status casing differs between clients ('Approved' web, 'approved' mobile).
  IF lower(COALESCE(NEW.status, '')) = 'approved'
     AND NEW.request_type = 'PTO'
     AND NEW.user_id IS NOT NULL
     AND NEW.end_date >= NEW.start_date THEN
    INSERT INTO public.pto_days (user_id, pto_date, time_off_request_id)
    SELECT NEW.user_id, d::date, NEW.id
    FROM generate_series(NEW.start_date::timestamp, NEW.end_date::timestamp, interval '1 day') AS d
    ON CONFLICT (user_id, pto_date) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

-- Trigger-only function: never callable over /rest/v1/rpc.
REVOKE EXECUTE ON FUNCTION public.sync_pto_days_from_time_off() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS time_off_requests_sync_pto_days ON public.time_off_requests;
CREATE TRIGGER time_off_requests_sync_pto_days
  AFTER INSERT OR UPDATE OF status, request_type, start_date, end_date, user_id
  ON public.time_off_requests
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_pto_days_from_time_off();
