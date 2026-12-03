-- Existing databases only. Run as srac_admin before reapplying db/seed.sql.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'srac_owner') THEN
    PERFORM set_config('role', 'srac_owner', true);
  END IF;
END
$$;

ALTER TABLE doc_type ADD COLUMN IF NOT EXISTS requires_reporting_year boolean NOT NULL DEFAULT false;
ALTER TABLE document ALTER COLUMN period_year DROP NOT NULL;

UPDATE doc_type SET requires_reporting_year = true
WHERE type_name IN ('Annual report', 'Financial') AND NOT requires_reporting_year;

COMMIT;
