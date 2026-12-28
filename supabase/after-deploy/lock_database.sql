-- Server-checked sign-in, step 2 of 2: turn off the old open access.
-- Run on the live database on 2026-12-28.
--
-- RUN BY HAND, ONLY ONCE THE NEW SIGN-IN IS LIVE ON THE WEBSITE. Kept out of
-- migrations/ so nothing applies it automatically. Pages still running
-- the old version stop working when this runs.
--
-- To undo in an emergency, per table:
--   CREATE POLICY anon_access ON public.<table> FOR ALL TO anon USING (true) WITH CHECK (true);
-- and GRANT SELECT ON public.users TO anon;

-- The http extension put functions that make web requests from the database
-- where anyone could call them. `extensions` isn't reachable through the API.
DROP EXTENSION IF EXISTS http;
CREATE EXTENSION http WITH SCHEMA extensions;
ALTER FUNCTION public.send_push_notification(text) SET search_path TO public, extensions, pg_temp;
ALTER FUNCTION public.send_push_notification(text, text) SET search_path TO public, extensions, pg_temp;
ALTER FUNCTION public.send_schedule_notifications(text[], text) SET search_path TO public, extensions, pg_temp;
ALTER FUNCTION public.send_targeted_notification(uuid[], text, text) SET search_path TO public, extensions, pg_temp;

DO $$
DECLARE
  r record;
BEGIN
  -- Every policy that let anyone in. The 'staff ...' ones from step 1 remain.
  FOR r IN
    SELECT tablename, policyname FROM pg_policies
    WHERE schemaname = 'public'
      AND policyname IN ('anon_access', 'Allow all access', 'Allow public read access',
        'Allow public insert access', 'Allow public update access', 'Allow public delete access')
  LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', r.policyname, r.tablename);
  END LOOP;

  -- Old functions could approve accounts, change passwords, test PINs, message
  -- everyone and make web requests, all without signing in.
  FOR r IN
    SELECT p.oid::regprocedure AS fn FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace AND p.proname NOT LIKE 'staff\_%'
      AND p.proowner = current_user::regrole
      AND has_function_privilege('anon', p.oid, 'execute')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', r.fn);
  END LOOP;
END $$;

-- PINs, passwords and phone tokens can't be read by anyone, managers included.
REVOKE SELECT ON public.users FROM anon, authenticated;
GRANT SELECT (id, name, payroll_name, role, is_approved, is_salary, pay_rate, tax_status, site,
  avatar, hire_date, removed_at, two_factor_enabled, has_pending_pin, has_pending_password)
  ON public.users TO anon, authenticated;

REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
