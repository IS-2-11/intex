-- Account page settings (GET /account, src/routes/account.js). Additive and safe to run again:
-- one optional row per staff member, every column nullable (NULL = the default). The app works
-- before this runs (it falls back to the defaults and says settings can't be saved yet).
BEGIN;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'srac_owner') THEN
    PERFORM set_config('role', 'srac_owner', true);
  END IF;
END
$$;
CREATE TABLE IF NOT EXISTS staff_preference (
  user_id         integer PRIMARY KEY REFERENCES staff_user (user_id) ON DELETE CASCADE,
  phone           varchar(40),
  photo_path      varchar(300),                -- storage key staff/<uuid>.webp, served only to signed-in staff
  text_size       varchar(10) CHECK (text_size IN ('normal', 'large', 'larger')),
  theme           varchar(10) CHECK (theme IN ('light', 'dark', 'system')),
  language        varchar(10) CHECK (language IN ('en')),
  notify_assigned boolean,                     -- email me when an inquiry is assigned to me (NULL = yes)
  updated_at      timestamptz NOT NULL DEFAULT now()
);
COMMIT;
