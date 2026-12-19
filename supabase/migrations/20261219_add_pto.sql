-- Paid time off (PTO), counted in days.
--
-- * users.pto_days_per_year — PTO days an employee gets each calendar year
--   (10 by default; a manager can change it on the Edit Employee panel).
-- * public.pto_days — one row per PTO day used. A manager uses PTO by typing
--   "PTO" into an employee's day on the weekly schedule; saving the schedule
--   writes the rows here. PTO left = pto_days_per_year − rows this year.
--
-- PTO is kept in its own table rather than read back out of schedules so the
-- year's count survives old schedules being deleted.

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS pto_days_per_year integer NOT NULL DEFAULT 10;

CREATE TABLE IF NOT EXISTS public.pto_days (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  pto_date date NOT NULL,
  -- The schedule that assigned it (null once that schedule is deleted).
  schedule_id uuid REFERENCES public.schedules (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, pto_date)
);

-- Payroll and the PTO counter both read PTO by date range.
CREATE INDEX IF NOT EXISTS pto_days_pto_date_idx ON public.pto_days (pto_date);

ALTER TABLE public.pto_days ENABLE ROW LEVEL SECURITY;

-- Matches the app's current anon-key access model (see docs/auth-redesign.md);
-- this table is tightened alongside the others when RLS is hardened.
DROP POLICY IF EXISTS "Allow all access" ON public.pto_days;
CREATE POLICY "Allow all access" ON public.pto_days
  FOR ALL USING (true) WITH CHECK (true);
