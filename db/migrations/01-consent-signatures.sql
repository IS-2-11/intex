-- Apply as srac_admin before deploying the signature-enabled field app.
BEGIN;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'srac_owner') THEN
    PERFORM set_config('role', 'srac_owner', true);
  END IF;
END
$$;
ALTER TABLE consent
  ADD COLUMN IF NOT EXISTS signature_png bytea,
  ADD COLUMN IF NOT EXISTS signed_terms text,
  ADD COLUMN IF NOT EXISTS terms_version varchar(40);
COMMIT;
