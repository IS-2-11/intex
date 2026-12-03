-- Financial disclosure upgrade (PR #31). Existing databases only. Run as srac_admin before reapplying db/seed.sql.
-- The Deploy workflow does NOT run SQL: run this on RDS by hand BEFORE deploying the financial reports page.
-- It adds doc_type.requires_reporting_year (annual filings and statements need a year) and lets
-- document.period_year be NULL for standing records (registration, policies) that apply to every year.
-- Safe to run again: IF NOT EXISTS, DROP NOT NULL and a guarded UPDATE. scripts/lib/dbsetup.js runs it
-- automatically for the laptop and test databases.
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
