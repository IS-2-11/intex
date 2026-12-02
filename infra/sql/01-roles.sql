-- SR&C database roles. Run as srac_admin in the srac database. Safe to run more than once.
-- This file has no passwords and doesn't create any tables.
--
--   srac_admin  Managed by RDS. Use only for setup and repairs. The app must never use it.
--   srac_owner  Owns the tables. It can't sign in.
--   srac_app    Used by the app. It can read and change data, but not create or delete tables.
--
-- Set the srac_app password separately to match its Secrets Manager secret. Keep the password
-- out of SQL files, commands and logs.
--
-- Before creating tables, run:  SET ROLE srac_owner;
-- Otherwise, srac_admin will own the tables and the app won't be able to use them.
-- Run CREATE EXTENSION commands (such as pg_trgm) as srac_admin, before SET ROLE.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'srac_owner') THEN
    CREATE ROLE srac_owner NOLOGIN;
  END IF;
  -- srac_app can't sign in with a password until one is set.
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'srac_app') THEN
    CREATE ROLE srac_app LOGIN;
  END IF;
END
$$;

-- Keep these limits even if the roles already exist.
ALTER ROLE srac_owner NOLOGIN NOCREATEDB NOCREATEROLE;
ALTER ROLE srac_app LOGIN NOCREATEDB NOCREATEROLE;

-- Lets srac_admin use SET ROLE srac_owner. PostgreSQL 16+ doesn't do this automatically.
GRANT srac_owner TO srac_admin WITH INHERIT TRUE, SET TRUE;

-- Remove default access, then give each role only what it needs.
REVOKE ALL ON DATABASE srac FROM PUBLIC;
GRANT CONNECT ON DATABASE srac TO srac_app;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO srac_owner;
GRANT USAGE ON SCHEMA public TO srac_app;

-- Give the app access to tables and ID sequences that srac_owner creates later.
ALTER DEFAULT PRIVILEGES FOR ROLE srac_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO srac_app;
ALTER DEFAULT PRIVILEGES FOR ROLE srac_owner IN SCHEMA public
  GRANT USAGE ON SEQUENCES TO srac_app;

COMMIT;

-- After creating audit_log, stop the app from changing or deleting its records:
--   REVOKE UPDATE, DELETE ON audit_log FROM srac_app;
