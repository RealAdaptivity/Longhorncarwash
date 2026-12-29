-- Let an Assistant Site Manager, Site Manager or Admin see someone's current PIN
-- in Edit Employee.
--
-- Sign-in keeps using the scrambled copy (users.pin_hash). A second, encrypted
-- copy is kept in private.staff_pins. Its key is made here and lives in Supabase
-- Vault, so neither the website's public key nor the users table can read a PIN.
-- The copy is written when a PIN is set, and when someone signs in with theirs
-- (that fills in the PINs that were set before this).
BEGIN;
SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'pin_view_key') THEN
    PERFORM vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'pin_view_key',
      'Encrypts the PIN copies that managers can view');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS private.staff_pins (
  -- Deferred: a new account's PIN is copied just before its row is saved.
  user_id uuid PRIMARY KEY REFERENCES public.users (id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  pin_encrypted bytea NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE private.staff_pins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.staff_pins FROM PUBLIC, anon, authenticated;

-- Never blocks a sign-in or a PIN change. staff_view_pin ignores a stale copy.
CREATE OR REPLACE FUNCTION private.keep_pin_copy(p_user_id uuid, p_pin text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  INSERT INTO private.staff_pins (user_id, pin_encrypted)
  SELECT p_user_id, extensions.pgp_sym_encrypt(p_pin, decrypted_secret)
  FROM vault.decrypted_secrets WHERE name = 'pin_view_key'
  ON CONFLICT (user_id) DO UPDATE SET pin_encrypted = excluded.pin_encrypted, updated_at = now();
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Could not keep the PIN copy: %', SQLSTATE;
END;
$$;
REVOKE ALL ON FUNCTION private.keep_pin_copy(uuid, text) FROM PUBLIC, anon, authenticated;

-- Same people who may edit schedules, and nobody above their own role: a PIN
-- signs in as its owner.
CREATE OR REPLACE FUNCTION public.staff_view_pin(p_user_id uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_role text := private.staff_role();
  v_user public.users;
  v_pin text;
BEGIN
  IF v_role IS NULL OR v_role NOT IN ('Admin', 'Manager', 'Site Manager', 'Assistant Site Manager') THEN
    RAISE EXCEPTION 'Your role can''t see PINs.' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_user FROM public.users u WHERE u.id = p_user_id AND u.removed_at IS NULL;
  IF private.role_rank(v_user.role) > private.role_rank(v_role) THEN
    RAISE EXCEPTION 'You can''t see the PIN of someone above your role.' USING ERRCODE = '42501';
  END IF;
  SELECT extensions.pgp_sym_decrypt(p.pin_encrypted, s.decrypted_secret) INTO v_pin
  FROM private.staff_pins p, vault.decrypted_secrets s
  WHERE p.user_id = v_user.id AND s.name = 'pin_view_key';
  IF v_pin IS NULL OR v_user.pin_hash IS DISTINCT FROM extensions.crypt(v_pin, v_user.pin_hash) THEN
    RETURN jsonb_build_object('pin', NULL);
  END IF;
  RETURN jsonb_build_object('pin', v_pin);
END;
$$;

-- As before, plus keeping (or, for a removed account, deleting) the copy.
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
    DELETE FROM private.staff_pins WHERE user_id = NEW.id;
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
      PERFORM private.keep_pin_copy(NEW.id, NEW.pin);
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

-- As before, plus keeping the copy.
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
  PERFORM private.keep_pin_copy(v_user.id, p_pin);
  RETURN private.open_session(v_user.id, interval '60 days');
END;
$$;

COMMIT;
