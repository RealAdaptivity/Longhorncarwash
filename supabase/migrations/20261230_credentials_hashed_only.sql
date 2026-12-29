-- Stop keeping readable PINs and passwords. Sign-in already checks scrambled
-- copies (pin_hash, password_hash), so nobody has to sign in again.
--
-- users.pin, password and two_factor_pin can still be written: the trigger
-- scrambles what is written and clears it before it is stored. A requested PIN
-- (pending_pin) stays readable until a manager approves or rejects it, because
-- approving has to check that nobody else uses it.
BEGIN;

-- Never clear a readable PIN or password whose scrambled copy wouldn't work.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.users
    WHERE (coalesce(pin, '') <> '' AND pin_hash IS DISTINCT FROM extensions.crypt(pin, pin_hash))
       OR (coalesce(password, '') <> '' AND password_hash IS DISTINCT FROM extensions.crypt(password, password_hash))
  ) THEN
    RAISE EXCEPTION 'A scrambled PIN or password does not match. Nothing was changed.';
  END IF;
END $$;

ALTER TABLE public.users ALTER COLUMN pin DROP NOT NULL;

CREATE OR REPLACE FUNCTION public.users_sync_credential_hashes() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NEW.removed_at IS NOT NULL THEN
    -- Removed: nothing of theirs opens the app, and their PIN is free again.
    NEW.pin_hash := NULL;
    NEW.password_hash := NULL;
    NEW.two_factor_pin := NULL;
    NEW.pending_pin := NULL;
    NEW.pending_password := NULL;
  ELSE
    IF NEW.pin IS NOT NULL THEN
      IF NEW.pin !~ '^\d{4}$' THEN
        RAISE EXCEPTION 'A PIN must be 4 digits.' USING ERRCODE = 'check_violation';
      END IF;
      PERFORM pg_advisory_xact_lock(hashtext('lcw_pin_uniqueness'));
      IF EXISTS (SELECT 1 FROM public.users u
                 WHERE u.id <> NEW.id AND u.pin_hash = extensions.crypt(NEW.pin, u.pin_hash)) THEN
        RAISE EXCEPTION 'PIN is already in use' USING ERRCODE = 'unique_violation';
      END IF;
      NEW.pin_hash := extensions.crypt(NEW.pin, extensions.gen_salt('bf'));
    ELSIF TG_OP = 'INSERT' THEN
      RAISE EXCEPTION 'A PIN is required.' USING ERRCODE = 'not_null_violation';
    END IF;

    IF NEW.role = 'Employee' THEN
      -- Only management signs in with a password.
      NEW.password_hash := NULL;
      NEW.pending_password := NULL;
    ELSE
      IF coalesce(NEW.password, '') <> '' THEN
        NEW.password_hash := extensions.crypt(NEW.password, extensions.gen_salt('bf'));
      END IF;
      IF NEW.pending_password IS NOT NULL
         AND (TG_OP = 'INSERT' OR NEW.pending_password IS DISTINCT FROM OLD.pending_password) THEN
        NEW.pending_password := extensions.crypt(NEW.pending_password, extensions.gen_salt('bf'));
      END IF;
    END IF;

    IF NEW.two_factor_pin IS NOT NULL
       AND (TG_OP = 'INSERT' OR NEW.two_factor_pin IS DISTINCT FROM OLD.two_factor_pin) THEN
      NEW.two_factor_pin := extensions.crypt(NEW.two_factor_pin, extensions.gen_salt('bf'));
    END IF;
  END IF;
  NEW.pin := NULL;
  NEW.password := NULL;
  RETURN NEW;
END;
$$;

-- Same rules as before, and now also for the scrambled copies.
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
    (OLD.name, OLD.payroll_name, OLD.role, OLD.pin, OLD.password, OLD.pin_hash, OLD.password_hash,
     OLD.pay_rate, OLD.is_salary, OLD.is_approved, OLD.removed_at, OLD.two_factor_enabled,
     OLD.two_factor_pin, OLD.hire_date)
    IS DISTINCT FROM
    (NEW.name, NEW.payroll_name, NEW.role, NEW.pin, NEW.password, NEW.pin_hash, NEW.password_hash,
     NEW.pay_rate, NEW.is_salary, NEW.is_approved, NEW.removed_at, NEW.two_factor_enabled,
     NEW.two_factor_pin, NEW.hire_date)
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

-- pending_password now holds a scrambled copy, so approving moves it across.
CREATE OR REPLACE FUNCTION public.staff_approve_reset(p_kind text, p_user_id uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT private.can_manage_site() THEN RAISE EXCEPTION 'Only a manager can do this.' USING ERRCODE = '42501'; END IF;
  IF p_kind = 'pin' THEN
    UPDATE public.users SET pin = pending_pin, pending_pin = NULL
    WHERE id = p_user_id AND pending_pin IS NOT NULL;
  ELSE
    UPDATE public.users SET password_hash = pending_password, pending_password = NULL
    WHERE id = p_user_id AND pending_password IS NOT NULL;
  END IF;
  RETURN CASE WHEN FOUND THEN 'ok' ELSE 'gone' END;
EXCEPTION WHEN unique_violation THEN
  RETURN 'in_use';
END;
$$;

CREATE OR REPLACE FUNCTION public.staff_login_password(p_name text, p_password text, p_code text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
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
    ELSIF v_user.two_factor_pin IS DISTINCT FROM extensions.crypt(p_code, v_user.two_factor_pin) THEN
      PERFORM private.log_attempt('login', p_name, false);
      RETURN jsonb_build_object('error', 'invalid_code');
    END IF;
  END IF;
  PERFORM private.log_attempt('login', p_name, true);
  RETURN private.open_session(v_user.id, interval '1 day');
END;
$$;

-- Older functions nothing calls any more (the API can't reach them). Kept
-- correct in case they are used again.
CREATE OR REPLACE FUNCTION public.approve_password_change(p_user_id uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  UPDATE public.users SET password_hash = pending_password, pending_password = NULL
  WHERE id = p_user_id AND pending_password IS NOT NULL;
$$;
CREATE OR REPLACE FUNCTION public.verify_manager_2fa(p_user_id uuid, p_pin text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.users u
    WHERE u.id = p_user_id AND u.two_factor_pin = extensions.crypt(p_pin, u.two_factor_pin));
$$;

-- The scrambled copies are only ever written by the database itself. A new
-- column that the app should write needs its own GRANT from here on.
REVOKE INSERT, UPDATE ON public.users FROM anon, authenticated;
GRANT INSERT (name, payroll_name, pin, password, role, is_approved, is_salary, pay_rate,
  tax_status, site, avatar, hire_date) ON public.users TO anon, authenticated;
GRANT UPDATE (name, payroll_name, pin, password, role, is_approved, is_salary, pay_rate,
  tax_status, site, avatar, hire_date, removed_at, push_token, pending_pin, pending_password,
  two_factor_enabled, two_factor_pin) ON public.users TO anon, authenticated;

-- Clear what is stored now. The check below stops the whole change if a 2-step
-- PIN or a waiting password is still readable (there were none).
UPDATE public.users SET pin = NULL, password = NULL
WHERE pin IS NOT NULL OR password IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.users WHERE pin IS NOT NULL OR password IS NOT NULL
             OR two_factor_pin ~ '^\d{4}$' OR (pending_password IS NOT NULL AND pending_password !~ '^\$2')) THEN
    RAISE EXCEPTION 'A readable PIN or password is left. Nothing was changed.';
  END IF;
END $$;

COMMIT;
