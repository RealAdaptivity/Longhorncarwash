-- PTO reason: planned PTO needs 2 weeks' notice; sick days and rain days don't.
-- NULL on unpaid Time Off requests (and on PTO requests made before this column).
ALTER TABLE public.time_off_requests
  ADD COLUMN IF NOT EXISTS pto_reason text
  CHECK (pto_reason IS NULL OR pto_reason IN ('Planned', 'Sick Day', 'Rain Day'));
