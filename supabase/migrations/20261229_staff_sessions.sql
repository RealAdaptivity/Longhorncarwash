-- Server-checked sign-in, step 1 of 2. Adds only: the old open access keeps
-- working until supabase/after-deploy/lock_database.sql is run.
--
-- Signing in returns a random token. The app sends it as the `x-staff-token`
-- header, and the row policies below use it to work out who is asking.
-- Functions in `private` are not reachable through the API.

CREATE SCHEMA IF NOT EXISTS private;
GRANT USAGE ON SCHEMA private TO anon, authenticated;

CREATE TABLE IF NOT EXISTS private.staff_sessions (
  token_hash bytea PRIMARY KEY, -- only a hash is stored
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS staff_sessions_user_id ON private.staff_sessions (user_id);

CREATE TABLE IF NOT EXISTS private.login_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  ip text NOT NULL,
  kind text NOT NULL, -- 'login' or 'request'
  name text,
  ok boolean NOT NULL
);
CREATE INDEX IF NOT EXISTS login_attempts_at ON private.login_attempts (at);

REVOKE ALL ON ALL TABLES IN SCHEMA private FROM PUBLIC, anon, authenticated;

-- ---------- who is asking ----------
CREATE OR REPLACE FUNCTION private.request_header(p_name text) RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT nullif(current_setting('request.headers', true), '')::json ->> p_name;
$$;

CREATE OR REPLACE FUNCTION private.staff_user_id() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT s.user_id
  FROM private.staff_sessions s
  JOIN public.users u ON u.id = s.user_id
  WHERE s.token_hash = extensions.digest(private.request_header('x-staff-token'), 'sha256')
    AND s.expires_at > now()
    AND u.is_approved
    AND u.removed_at IS NULL;
$$;

CREATE OR REPLACE FUNCTION private.staff_role() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT u.role FROM public.users u WHERE u.id = private.staff_user_id();
$$;

CREATE OR REPLACE FUNCTION private.is_staff() RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT private.staff_user_id() IS NOT NULL;
$$;

-- Any management role (sees everyone's hours and pay).
CREATE OR REPLACE FUNCTION private.is_manager() RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT coalesce(private.staff_role() IN
    ('Admin','Manager','Site Manager','Assistant Site Manager','Supervisor','Payroll'), false);
$$;

-- Employee records, checklists and site settings: every manager but Payroll.
CREATE OR REPLACE FUNCTION private.can_manage_site() RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT coalesce(private.staff_role() IN
    ('Admin','Manager','Site Manager','Assistant Site Manager','Supervisor'), false);
$$;

-- Keep in step with canEditSchedules() in modules/utils.js.
CREATE OR REPLACE FUNCTION private.can_edit_schedules() RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT coalesce(private.staff_role() IN
    ('Admin','Manager','Site Manager','Assistant Site Manager'), false);
$$;

CREATE OR REPLACE FUNCTION private.role_rank(p_role text) RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE p_role
    WHEN 'Admin' THEN 5 WHEN 'Manager' THEN 4 WHEN 'Site Manager' THEN 3
    WHEN 'Assistant Site Manager' THEN 2 WHEN 'Supervisor' THEN 1 WHEN 'Payroll' THEN 1
    ELSE 0 END;
$$;

-- ---------- wrong-guess limits ----------
-- cf-connecting-ip is set by Cloudflare and can't be faked by the caller, unlike
-- the start of x-forwarded-for.
CREATE OR REPLACE FUNCTION private.client_ip() RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT coalesce(
    private.request_header('cf-connecting-ip'),
    trim(reverse(split_part(reverse(private.request_header('x-forwarded-for')), ',', 1))),
    'unknown');
$$;

-- PINs are only 4 digits, so guessing has to be slow. A place where someone has
-- signed in during the last 30 days (the store, a phone's home Wi-Fi) only has
-- its own limit; all other places share one daily limit, so guessing from many
-- addresses at once doesn't help, and can't lock the store out.
CREATE OR REPLACE FUNCTION private.login_blocked(p_name text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_ip text := private.client_ip();
  v_known boolean;
BEGIN
  -- One at a time, so parallel guesses can't slip past the count.
  PERFORM pg_advisory_xact_lock(hashtext('lcw_login'));
  DELETE FROM private.login_attempts WHERE at < now() - interval '31 days';
  SELECT EXISTS (SELECT 1 FROM private.login_attempts
    WHERE kind = 'login' AND ok AND ip = v_ip AND at > now() - interval '30 days') INTO v_known;

  IF (SELECT count(*) FROM private.login_attempts WHERE kind = 'login' AND NOT ok
        AND ip = v_ip AND at > now() - interval '10 minutes')
     >= (CASE WHEN v_known THEN 20 ELSE 8 END) THEN
    RETURN true;
  END IF;
  IF p_name IS NOT NULL AND (SELECT count(*) FROM private.login_attempts WHERE kind = 'login'
        AND NOT ok AND name = lower(trim(p_name)) AND ip = v_ip
        AND at > now() - interval '1 hour') >= 15 THEN
    RETURN true;
  END IF;
  RETURN NOT v_known AND (
    SELECT count(*) FROM private.login_attempts a WHERE a.kind = 'login' AND NOT a.ok
      AND a.at > now() - interval '24 hours'
      AND NOT EXISTS (SELECT 1 FROM private.login_attempts k
        WHERE k.kind = 'login' AND k.ok AND k.ip = a.ip)
  ) >= 40;
END;
$$;

CREATE OR REPLACE FUNCTION private.log_attempt(p_kind text, p_name text, p_ok boolean) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  INSERT INTO private.login_attempts (ip, kind, name, ok)
  VALUES (private.client_ip(), p_kind, left(lower(trim(p_name)), 100), p_ok);
$$;

-- ---------- sessions ----------
CREATE OR REPLACE FUNCTION private.staff_profile(p_user_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object('id', u.id, 'name', u.name, 'role', u.role,
    'is_approved', u.is_approved, 'is_salary', u.is_salary, 'pay_rate', u.pay_rate,
    'tax_status', u.tax_status, 'two_factor_enabled', coalesce(u.two_factor_enabled, false))
  FROM public.users u WHERE u.id = p_user_id;
$$;

CREATE OR REPLACE FUNCTION private.open_session(p_user_id uuid, p_length interval) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_token text := encode(extensions.gen_random_bytes(32), 'hex');
BEGIN
  DELETE FROM private.staff_sessions WHERE expires_at < now();
  INSERT INTO private.staff_sessions (token_hash, user_id, expires_at)
  VALUES (extensions.digest(v_token, 'sha256'), p_user_id, now() + p_length);
  RETURN jsonb_build_object('token', v_token, 'user', private.staff_profile(p_user_id));
END;
$$;

-- Errors come back as {"error": ...} rather than being raised: raising would
-- roll back the record of the wrong guess.
CREATE OR REPLACE FUNCTION public.staff_login_pin(p_pin text, p_name text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_user public.users;
BEGIN
  IF private.login_blocked(p_name) THEN
    RETURN jsonb_build_object('error', 'too_many');
  END IF;
  IF p_pin ~ '^\d{4}$' THEN
    SELECT * INTO v_user FROM public.users u
    WHERE u.removed_at IS NULL
      AND (p_name IS NULL OR lower(trim(u.name)) = lower(trim(p_name)))
      AND u.pin_hash = extensions.crypt(p_pin, u.pin_hash)
    LIMIT 1;
  END IF;
  PERFORM private.log_attempt('login', p_name, coalesce(v_user.is_approved, false));
  IF v_user.id IS NULL THEN
    RETURN jsonb_build_object('error', 'invalid');
  ELSIF NOT coalesce(v_user.is_approved, false) THEN
    RETURN jsonb_build_object('error', 'not_approved');
  END IF;
  RETURN private.open_session(v_user.id, interval '60 days');
END;
$$;

CREATE OR REPLACE FUNCTION public.staff_login_password(p_name text, p_password text, p_code text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_user public.users;
BEGIN
  IF private.login_blocked(p_name) THEN
    RETURN jsonb_build_object('error', 'too_many');
  END IF;
  SELECT * INTO v_user FROM public.users u
  WHERE lower(trim(u.name)) = lower(trim(p_name))
    AND u.removed_at IS NULL AND u.is_approved AND u.role <> 'Employee'
    AND u.password_hash = extensions.crypt(p_password, u.password_hash)
  LIMIT 1;
  IF v_user.id IS NULL THEN
    PERFORM private.log_attempt('login', p_name, false);
    RETURN jsonb_build_object('error', 'invalid');
  END IF;
  IF v_user.two_factor_enabled THEN
    IF p_code IS NULL THEN
      RETURN jsonb_build_object('needs_code', true);
    ELSIF v_user.two_factor_pin IS DISTINCT FROM p_code THEN
      PERFORM private.log_attempt('login', p_name, false);
      RETURN jsonb_build_object('error', 'invalid_code');
    END IF;
  END IF;
  PERFORM private.log_attempt('login', p_name, true);
  RETURN private.open_session(v_user.id, interval '1 day');
END;
$$;

-- The signed-in person as they are now, or null if the sign-in is no longer
-- good. Using the app keeps a sign-in alive.
CREATE OR REPLACE FUNCTION public.staff_me() RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_id uuid := private.staff_user_id();
BEGIN
  IF v_id IS NULL THEN RETURN NULL; END IF;
  UPDATE private.staff_sessions SET expires_at = now() + interval '60 days'
  WHERE token_hash = extensions.digest(private.request_header('x-staff-token'), 'sha256')
    AND expires_at - created_at > interval '2 days';
  RETURN private.staff_profile(v_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.staff_logout() RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  DELETE FROM private.staff_sessions
  WHERE token_hash = extensions.digest(private.request_header('x-staff-token'), 'sha256');
$$;

-- A new PIN, password, or role change signs that person out everywhere.
CREATE OR REPLACE FUNCTION private.end_sessions_on_credential_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  DELETE FROM private.staff_sessions WHERE user_id = NEW.id;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS users_end_sessions ON public.users;
CREATE TRIGGER users_end_sessions AFTER UPDATE ON public.users FOR EACH ROW
WHEN (OLD.pin_hash IS DISTINCT FROM NEW.pin_hash OR OLD.password_hash IS DISTINCT FROM NEW.password_hash)
EXECUTE FUNCTION private.end_sessions_on_credential_change();

-- ---------- things a person does to their own account ----------
CREATE OR REPLACE FUNCTION public.staff_set_push_token(p_token text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_id uuid := private.staff_user_id();
BEGIN
  IF v_id IS NULL OR p_token IS NULL OR p_token !~ '^Expo(nent)?PushToken\[[^\]]+\]$' THEN
    RETURN;
  END IF;
  -- The phone now belongs to whoever just signed in on it.
  UPDATE public.users SET push_token = NULL WHERE push_token = p_token AND id <> v_id;
  UPDATE public.users SET push_token = p_token WHERE id = v_id AND push_token IS DISTINCT FROM p_token;
END;
$$;

CREATE OR REPLACE FUNCTION public.staff_set_avatar(p_avatar text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF private.staff_user_id() IS NULL THEN RAISE EXCEPTION 'Please sign in again.'; END IF;
  IF p_avatar !~ '^data:image/(png|jpeg|webp);base64,' OR length(p_avatar) > 2000000 THEN
    RAISE EXCEPTION 'That photo can''t be used.';
  END IF;
  UPDATE public.users SET avatar = p_avatar WHERE id = private.staff_user_id();
END;
$$;

CREATE OR REPLACE FUNCTION public.staff_set_2fa(p_enabled boolean, p_pin text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF private.staff_user_id() IS NULL THEN RAISE EXCEPTION 'Please sign in again.'; END IF;
  IF p_enabled AND coalesce(p_pin, '') !~ '^\d{4}$' THEN RAISE EXCEPTION '2-Step PIN must be 4 digits'; END IF;
  UPDATE public.users SET two_factor_enabled = p_enabled,
    two_factor_pin = CASE WHEN p_enabled THEN p_pin END
  WHERE id = private.staff_user_id();
END;
$$;

-- Forgot PIN / password: asked for before signing in, approved by a manager.
-- Doesn't say whether a PIN is taken (that would confirm a working PIN); the
-- manager finds out when approving.
CREATE OR REPLACE FUNCTION public.staff_request_reset(p_kind text, p_name text, p_value text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_id uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('lcw_login'));
  IF (SELECT count(*) FROM private.login_attempts WHERE kind = 'request'
        AND ip = private.client_ip() AND at > now() - interval '1 hour') >= 10 THEN
    RETURN 'too_many';
  END IF;
  PERFORM private.log_attempt('request', p_name, true);
  IF p_kind = 'pin' AND coalesce(p_value, '') !~ '^\d{4}$' THEN RETURN 'invalid'; END IF;
  IF coalesce(p_value, '') = '' OR length(p_value) > 200 THEN RETURN 'invalid'; END IF;
  SELECT id INTO v_id FROM public.users
  WHERE lower(trim(name)) = lower(trim(p_name)) AND is_approved AND removed_at IS NULL
    AND (p_kind = 'pin' OR role <> 'Employee')
  LIMIT 1;
  IF v_id IS NULL THEN RETURN 'not_found'; END IF;
  IF p_kind = 'pin' THEN
    UPDATE public.users SET pending_pin = p_value WHERE id = v_id;
  ELSE
    UPDATE public.users SET pending_password = p_value WHERE id = v_id;
  END IF;
  RETURN 'ok';
END;
$$;

-- ---------- managers ----------
-- Lets the approvals list show a request without sending the PIN or password.
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS has_pending_pin boolean
    GENERATED ALWAYS AS (coalesce(pending_pin, '') <> '') STORED,
  ADD COLUMN IF NOT EXISTS has_pending_password boolean
    GENERATED ALWAYS AS (coalesce(pending_password, '') <> '') STORED;

CREATE OR REPLACE FUNCTION public.staff_approve_reset(p_kind text, p_user_id uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT private.can_manage_site() THEN RAISE EXCEPTION 'Only a manager can do this.' USING ERRCODE = '42501'; END IF;
  IF p_kind = 'pin' THEN
    UPDATE public.users SET pin = pending_pin, pending_pin = NULL
    WHERE id = p_user_id AND pending_pin IS NOT NULL;
  ELSE
    UPDATE public.users SET password = pending_password, pending_password = NULL
    WHERE id = p_user_id AND pending_password IS NOT NULL;
  END IF;
  RETURN CASE WHEN FOUND THEN 'ok' ELSE 'gone' END;
EXCEPTION WHEN unique_violation THEN
  RETURN 'in_use';
END;
$$;

-- Without this, a Supervisor could make themselves an Admin, or reset an
-- Admin's password and sign in as them.
CREATE OR REPLACE FUNCTION private.guard_user_changes() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_actor uuid := private.staff_user_id();
  v_rank integer := private.role_rank(private.staff_role());
BEGIN
  IF v_actor IS NULL OR v_rank = 5 THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP <> 'INSERT' AND private.role_rank(OLD.role) > v_rank AND (
    TG_OP = 'DELETE' OR
    (OLD.name, OLD.payroll_name, OLD.role, OLD.pin, OLD.password, OLD.pay_rate, OLD.is_salary,
     OLD.is_approved, OLD.removed_at, OLD.two_factor_enabled, OLD.two_factor_pin, OLD.hire_date)
    IS DISTINCT FROM
    (NEW.name, NEW.payroll_name, NEW.role, NEW.pin, NEW.password, NEW.pay_rate, NEW.is_salary,
     NEW.is_approved, NEW.removed_at, NEW.two_factor_enabled, NEW.two_factor_pin, NEW.hire_date)
  ) THEN
    RAISE EXCEPTION 'You can''t change the account of someone above your role.' USING ERRCODE = '42501';
  END IF;
  IF TG_OP <> 'DELETE' AND private.role_rank(NEW.role) > v_rank
     AND (TG_OP = 'INSERT' OR NEW.role IS DISTINCT FROM OLD.role) THEN
    RAISE EXCEPTION 'You can''t give someone a role above your own.' USING ERRCODE = '42501';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
DROP TRIGGER IF EXISTS users_guard_changes ON public.users;
CREATE TRIGGER users_guard_changes BEFORE INSERT OR UPDATE OR DELETE ON public.users
FOR EACH ROW EXECUTE FUNCTION private.guard_user_changes();

-- Names, roles, photos and who's on the clock: what every employee may know
-- about co-workers.
CREATE OR REPLACE FUNCTION public.staff_directory()
RETURNS TABLE (id uuid, name text, role text, avatar text, is_clocked_in boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT u.id, u.name, u.role, u.avatar, coalesce((
    SELECT l.action IN ('IN', 'CLOCK_IN', 'END_LUNCH') FROM public.time_logs l
    WHERE l.user_id = u.id AND l.created_at > now() - interval '3 days'
      AND l.action IN ('IN', 'OUT', 'START_LUNCH', 'END_LUNCH', 'CLOCK_IN', 'CLOCK_OUT')
    ORDER BY l.created_at DESC LIMIT 1), false)
  FROM public.users u
  WHERE private.is_staff() AND u.is_approved AND u.removed_at IS NULL
  ORDER BY u.name;
$$;

CREATE OR REPLACE FUNCTION public.staff_notify_schedule(p_names text[], p_week text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT private.can_edit_schedules() THEN RAISE EXCEPTION 'Not allowed' USING ERRCODE = '42501'; END IF;
  RETURN public.send_schedule_notifications(p_names, p_week);
END;
$$;
CREATE OR REPLACE FUNCTION public.staff_notify_users(p_user_ids uuid[], p_title text, p_body text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT private.can_manage_site() THEN RAISE EXCEPTION 'Not allowed' USING ERRCODE = '42501'; END IF;
  RETURN public.send_targeted_notification(p_user_ids, p_title, p_body);
END;
$$;
CREATE OR REPLACE FUNCTION public.staff_notify_everyone(p_message text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT private.can_manage_site() THEN RAISE EXCEPTION 'Not allowed' USING ERRCODE = '42501'; END IF;
  RETURN public.send_push_notification(p_message,
    (SELECT u.name FROM public.users u WHERE u.id = private.staff_user_id()));
END;
$$;

-- ---------- who may see and change each table ----------
-- (SELECT fn()) makes Postgres work each check out once per request, not per row.
DO $$
DECLARE
  me text := '(SELECT private.staff_user_id())';
  staff text := '(SELECT private.is_staff())';
  mgr text := '(SELECT private.is_manager())';
  site text := '(SELECT private.can_manage_site())';
  sched text := '(SELECT private.can_edit_schedules())';
  setting text := format(
    '(%s AND CASE WHEN id LIKE ''comm\_%%'' THEN (SELECT private.staff_role()) = ''Admin'''
    ' WHEN id = ''schedule_template_standard'' THEN %s'
    ' WHEN id = ''custom_payroll_format'' THEN true ELSE %s END)',
    '(SELECT private.is_manager())', '(SELECT private.can_edit_schedules())', '(SELECT private.can_manage_site())');
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('users', 'select', format('id = %s OR %s', me, mgr), NULL),
    ('users', 'insert', NULL, format('%s AND is_approved = false', site)),
    ('users', 'update', site, site),
    ('users', 'delete', format('%s AND is_approved = false AND removed_at IS NULL', site), NULL),

    ('time_logs', 'select', format('user_id = %s OR %s', me, mgr), NULL),
    -- Employees add only their own punches. Offline punches arrive late, so a
    -- week back is allowed, plus an hour ahead for a clock that runs fast.
    ('time_logs', 'insert', NULL, format('%s OR (user_id = %s AND edited_by_manager IS NULL'
      ' AND action IN (''IN'',''OUT'',''START_LUNCH'',''END_LUNCH'',''TIMESHEET_APPROVED'')'
      ' AND created_at BETWEEN now() - interval ''7 days'' AND now() + interval ''1 hour'')', mgr, me)),
    ('time_logs', 'update', mgr, mgr),
    ('time_logs', 'delete', mgr, NULL),

    ('schedules', 'select', format('%s AND (status <> ''pending'' OR %s)', staff, mgr), NULL),
    ('schedules', 'insert', NULL, sched),
    ('schedules', 'update', sched, sched),
    ('schedules', 'delete', sched, NULL),

    ('time_off_requests', 'select', format('user_id = %s OR %s', me, mgr), NULL),
    ('time_off_requests', 'insert', NULL, format('(user_id = %s OR %s) AND lower(status) = ''pending''', me, site)),
    ('time_off_requests', 'update', mgr, mgr),
    ('early_clockin_approvals', 'select', format('user_id = %s OR %s', me, mgr), NULL),
    ('early_clockin_approvals', 'insert', NULL, format('(user_id = %s OR %s) AND status = ''pending'' AND approved_by IS NULL', me, site)),
    ('early_clockin_approvals', 'update', mgr, mgr),
    ('missed_punch_requests', 'select', format('user_id = %s OR %s', me, mgr), NULL),
    ('missed_punch_requests', 'insert', NULL, format('(user_id = %s OR %s) AND status = ''pending'' AND reviewed_by IS NULL', me, site)),
    ('missed_punch_requests', 'update', mgr, mgr),
    ('shift_swaps', 'select', format('original_user_id = %s OR target_user_id = %1$s OR %s', me, mgr), NULL),
    ('shift_swaps', 'insert', NULL, format('(original_user_id = %s OR %s) AND lower(status) = ''pending''', me, site)),
    ('shift_swaps', 'update', mgr, mgr),

    ('pto_days', 'select', format('user_id = %s OR %s', me, mgr), NULL),
    ('pto_days', 'insert', NULL, site),
    ('pto_days', 'update', site, site),
    ('pto_days', 'delete', site, NULL),
    ('pto_adjustments', 'select', format('user_id = %s OR %s', me, mgr), NULL),
    ('pto_adjustments', 'insert', NULL, site),

    ('checklists', 'select', staff, NULL),
    ('checklists', 'insert', NULL, site),
    ('checklists', 'update', site, site),
    ('checklists', 'delete', site, NULL),
    ('checklist_completions', 'select', staff, NULL),
    ('checklist_completions', 'insert', NULL, format('user_id = %s OR %s', me, mgr)),
    ('checklist_completions', 'delete', site, NULL),
    ('site_logs', 'select', staff, NULL),
    ('site_logs', 'insert', NULL, format('user_id = %s OR %s', me, mgr)),
    ('sales', 'select', format('employee_id = %s OR %s', me, mgr), NULL),

    ('settings', 'select', staff, NULL),
    ('settings', 'insert', NULL, setting),
    ('settings', 'update', setting, setting),
    ('settings', 'delete', setting, NULL)
  ) AS p(tbl, cmd, using_sql, check_sql)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', 'staff ' || r.cmd, r.tbl);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR %s TO anon, authenticated %s %s',
      'staff ' || r.cmd, r.tbl, r.cmd,
      CASE WHEN r.using_sql IS NOT NULL THEN 'USING (' || r.using_sql || ')' ELSE '' END,
      CASE WHEN r.check_sql IS NOT NULL THEN 'WITH CHECK (' || r.check_sql || ')' ELSE '' END);
  END LOOP;
END $$;

-- Policies run these as the caller; everything else in `private` is internal.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA private FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.request_header(text), private.staff_user_id(), private.staff_role(),
  private.is_staff(), private.is_manager(), private.can_manage_site(), private.can_edit_schedules()
  TO anon, authenticated;
