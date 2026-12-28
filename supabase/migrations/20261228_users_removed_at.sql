-- Removing an employee used to delete their row, and with it (ON DELETE
-- CASCADE) every punch and PTO day. Payroll records are kept for 2 years, so
-- the row now stays, marked with the date they were removed.
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS removed_at timestamptz;
COMMENT ON COLUMN public.users.removed_at IS 'Set when a manager removes an employee. The row stays so their punches and PTO are kept for payroll records.';
