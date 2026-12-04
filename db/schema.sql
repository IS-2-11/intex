-- SR&C database schema (IS 402 / DB-03). 54 tables + the photo_publishable view + the session table.
--
-- Source of truth: the database team's workbook (Final-SRCA-database-fields.xlsx, "Schema Summary",
-- "Field List", "Lookups" and the notes on the "3NF w IDs" tab). Names are snake_case, singular,
-- exactly as the Schema Summary tab. Surrogate keys are GENERATED ALWAYS AS IDENTITY.
--
-- HOW TO RUN (see db/README.md): as srac_admin on RDS, in an empty srac database.
--   psql ... -f db/schema.sql   then   psql ... -f db/seed.sql
-- The app itself NEVER runs this file: srac_app only has SELECT/INSERT/UPDATE/DELETE.
--
-- Safe to run again: every statement is IF NOT EXISTS / CREATE OR REPLACE and nothing is dropped.
-- (Changing an existing table needs a new migration file, not an edit here.)

-- ---------------------------------------------------------------------------------------------
-- STEP 1. EXTENSIONS. These need more privilege than srac_owner has, so they run BEFORE the role
-- switch below (infra/sql/01-roles.sql says the same). pg_trgm gives fuzzy name search for consent
-- withdrawal (workbook note on the consent table).
-- ---------------------------------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ---------------------------------------------------------------------------------------------
-- STEP 2. BECOME THE TABLE OWNER. If the srac_owner role exists, every table below is created as
-- srac_owner, so the default privileges from 01-roles.sql give srac_app its DML rights. We do it
-- here (not just in the README) because forgetting it makes srac_admin the owner, and then the app
-- gets "permission denied". On a laptop database without that role it does nothing.
-- ---------------------------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'srac_owner') THEN
    PERFORM set_config('role', 'srac_owner', false);
  END IF;
END
$$;

-- ---------------------------------------------------------------------------------------------
-- LOOKUP TABLES (dropdown lists). Names are UNIQUE so seed.sql can insert them idempotently and the
-- app can look values up by name instead of hard-coding ids.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS pillar (
  pillar_id   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  pillar_name varchar(60) NOT NULL UNIQUE,
  slug        varchar(60) NOT NULL UNIQUE,
  summary     text NOT NULL,
  goals       text NOT NULL
);

CREATE TABLE IF NOT EXISTS inquiry_type (
  inquiry_type_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type_name       varchar(40) NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS support_type (
  support_type_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  support_name    varchar(40) NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS giving_range (
  giving_range_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  range_label     varchar(40) NOT NULL UNIQUE,
  min_usd         numeric(12,2) NOT NULL CHECK (min_usd >= 0),
  max_usd         numeric(12,2),                       -- NULL = no upper limit ("$50,000+")
  CHECK (max_usd IS NULL OR max_usd >= min_usd)
);

CREATE TABLE IF NOT EXISTS crm_status (
  status_id   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  status_name varchar(40) NOT NULL UNIQUE,
  sort_order  smallint NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS contact_type (
  contact_type_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type_name       varchar(40) NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS org_type (
  org_type_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type_name   varchar(40) NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS country (
  country_id   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  country_name varchar(80) NOT NULL UNIQUE,
  iso_code     char(2) NOT NULL UNIQUE CHECK (iso_code = upper(iso_code))
);

CREATE TABLE IF NOT EXISTS province (
  province_id   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  province_name varchar(60) NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS role (
  role_id     integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  role_name   varchar(30) NOT NULL UNIQUE,
  can_publish boolean NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS entry_type (
  entry_type_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type_name     varchar(40) NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS review_status (
  review_status_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  status_name      varchar(40) NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS metric_type (
  metric_type_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  metric_name    varchar(40) NOT NULL UNIQUE,
  unit           varchar(30) NOT NULL
);

CREATE TABLE IF NOT EXISTS doc_type (
  doc_type_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type_name   varchar(40) NOT NULL UNIQUE,
  requires_reporting_year boolean NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS email_type (
  email_type_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type_name     varchar(40) NOT NULL UNIQUE
);

-- ---------------------------------------------------------------------------------------------
-- PEOPLE AND CRM
-- ---------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS staff_user (
  user_id       integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email         varchar(254) NOT NULL,
  first_name    varchar(80) NOT NULL,
  last_name     varchar(80) NOT NULL,
  role_id       integer NOT NULL REFERENCES role (role_id),
  password_hash varchar(255) NOT NULL,                -- bcrypt hash, never the password
  mfa_secret    text,                                  -- TOTP secret, stored ENCRYPTED by the app
  mfa_enabled   boolean NOT NULL DEFAULT false,
  is_active     boolean NOT NULL DEFAULT true,
  last_login_at timestamptz
);
-- Case-insensitive unique login email.
CREATE UNIQUE INDEX IF NOT EXISTS staff_user_email_lower_uq ON staff_user (lower(email));
CREATE INDEX IF NOT EXISTS staff_user_role_idx ON staff_user (role_id);

CREATE TABLE IF NOT EXISTS organization (
  organization_id   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_name          varchar(150) NOT NULL,
  org_type_id       integer NOT NULL REFERENCES org_type (org_type_id),
  is_public_partner boolean NOT NULL DEFAULT false
);
-- Not in the workbook: one organization row per name (ignoring case), so repeat inquiries from the
-- same organization share a row instead of creating near-duplicates. See db/README.md.
CREATE UNIQUE INDEX IF NOT EXISTS organization_name_lower_uq ON organization (lower(org_name));
CREATE INDEX IF NOT EXISTS organization_type_idx ON organization (org_type_id);

CREATE TABLE IF NOT EXISTS contact (
  contact_id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email                varchar(254) NOT NULL,          -- app trims + lowercases before saving
  first_name           varchar(80) NOT NULL,
  last_name            varchar(80) NOT NULL,
  phone                varchar(30),                    -- text: leading +, spaces
  job_title            varchar(100),
  organization_id      integer REFERENCES organization (organization_id),
  country_id           integer REFERENCES country (country_id),
  state_region         varchar(60),                    -- free text (workbook decision)
  contact_type_id      integer NOT NULL REFERENCES contact_type (contact_type_id),
  status_id            integer NOT NULL REFERENCES crm_status (status_id),  -- app sets "New"
  owner_user_id        integer REFERENCES staff_user (user_id),
  newsletter_opt_in    boolean NOT NULL DEFAULT false,
  newsletter_opt_in_at timestamptz,
  -- An opt-in must record when it happened (consent evidence).
  CHECK (NOT newsletter_opt_in OR newsletter_opt_in_at IS NOT NULL)
);
-- Workbook decision: Sarah@Example.com and sarah@example.com are ONE contact.
CREATE UNIQUE INDEX IF NOT EXISTS contact_email_lower_uq ON contact (lower(email));
CREATE INDEX IF NOT EXISTS contact_organization_idx ON contact (organization_id);
CREATE INDEX IF NOT EXISTS contact_country_idx ON contact (country_id);
CREATE INDEX IF NOT EXISTS contact_type_idx ON contact (contact_type_id);
CREATE INDEX IF NOT EXISTS contact_status_idx ON contact (status_id);
CREATE INDEX IF NOT EXISTS contact_owner_idx ON contact (owner_user_id);

CREATE TABLE IF NOT EXISTS inquiry (
  inquiry_id        integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contact_id        integer NOT NULL REFERENCES contact (contact_id),
  submitted_at      timestamptz NOT NULL DEFAULT now(),
  inquiry_type_id   integer NOT NULL REFERENCES inquiry_type (inquiry_type_id),
  giving_range_id   integer REFERENCES giving_range (giving_range_id),  -- donors/funders only (app rule)
  university_program varchar(150),                                       -- universities only (app rule)
  message           text NOT NULL CHECK (length(message) <= 5000),
  consent_to_contact boolean NOT NULL CHECK (consent_to_contact),       -- must be true to submit
  source_page       varchar(255) NOT NULL,
  first_response_at timestamptz,
  is_spam           boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS inquiry_contact_idx ON inquiry (contact_id);
CREATE INDEX IF NOT EXISTS inquiry_submitted_at_idx ON inquiry (submitted_at);
CREATE INDEX IF NOT EXISTS inquiry_type_idx ON inquiry (inquiry_type_id);
CREATE INDEX IF NOT EXISTS inquiry_giving_range_idx ON inquiry (giving_range_id);
-- Helps the "no reply yet" list (the 5-business-day flag is calculated, not stored).
CREATE INDEX IF NOT EXISTS inquiry_unanswered_idx ON inquiry (submitted_at) WHERE first_response_at IS NULL AND NOT is_spam;

CREATE TABLE IF NOT EXISTS inquiry_pillar (
  inquiry_id integer NOT NULL REFERENCES inquiry (inquiry_id) ON DELETE CASCADE,
  pillar_id  integer NOT NULL REFERENCES pillar (pillar_id),
  PRIMARY KEY (inquiry_id, pillar_id)
);
CREATE INDEX IF NOT EXISTS inquiry_pillar_pillar_idx ON inquiry_pillar (pillar_id);

CREATE TABLE IF NOT EXISTS inquiry_support_type (
  inquiry_id      integer NOT NULL REFERENCES inquiry (inquiry_id) ON DELETE CASCADE,
  support_type_id integer NOT NULL REFERENCES support_type (support_type_id),
  PRIMARY KEY (inquiry_id, support_type_id)
);
CREATE INDEX IF NOT EXISTS inquiry_support_type_support_idx ON inquiry_support_type (support_type_id);

CREATE TABLE IF NOT EXISTS contact_note (
  note_id        integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contact_id     integer NOT NULL REFERENCES contact (contact_id),
  note_num       integer NOT NULL CHECK (note_num >= 1),   -- 1, 2, 3 ... per contact (timeline order)
  note_text      text NOT NULL,
  author_user_id integer NOT NULL REFERENCES staff_user (user_id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (contact_id, note_num)
);
CREATE INDEX IF NOT EXISTS contact_note_author_idx ON contact_note (author_user_id);

CREATE TABLE IF NOT EXISTS additional_contact (
  additional_contact_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contact_id            integer NOT NULL REFERENCES contact (contact_id),
  addl_num              integer NOT NULL CHECK (addl_num >= 1),
  first_name            varchar(80) NOT NULL,
  last_name             varchar(80) NOT NULL,
  email                 varchar(254),
  phone                 varchar(30),
  role_title            varchar(100),
  UNIQUE (contact_id, addl_num)
);

CREATE TABLE IF NOT EXISTS email_log (
  email_id        integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  inquiry_id      integer NOT NULL REFERENCES inquiry (inquiry_id),
  email_type_id   integer NOT NULL REFERENCES email_type (email_type_id),
  to_address      varchar(254) NOT NULL,
  sent_at         timestamptz,                            -- NULL until actually sent
  delivery_status varchar(20) NOT NULL DEFAULT 'queued'
                  CHECK (delivery_status IN ('queued', 'sent', 'failed', 'skipped'))  -- skipped = email disabled / sandbox
);
CREATE INDEX IF NOT EXISTS email_log_inquiry_idx ON email_log (inquiry_id);
CREATE INDEX IF NOT EXISTS email_log_type_idx ON email_log (email_type_id);

CREATE TABLE IF NOT EXISTS gift (                        -- Later scope
  gift_id    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contact_id integer NOT NULL REFERENCES contact (contact_id),
  gift_date  date NOT NULL,
  gift_type  varchar(20) NOT NULL CHECK (gift_type IN ('gift', 'pledge', 'grant', 'in-kind')),
  amount     numeric(12,2) NOT NULL CHECK (amount > 0),
  currency   char(3) NOT NULL CHECK (currency IN ('USD', 'SBD')),
  pillar_id  integer REFERENCES pillar (pillar_id)
);
CREATE INDEX IF NOT EXISTS gift_contact_idx ON gift (contact_id);
CREATE INDEX IF NOT EXISTS gift_pillar_idx ON gift (pillar_id);

-- ---------------------------------------------------------------------------------------------
-- PROGRAMS, FIELD ENTRIES, PHOTOS AND CONSENT
-- ---------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS program (                     -- projects and businesses share one table
  program_id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  program_name        varchar(150) NOT NULL,
  program_type        varchar(10) NOT NULL CHECK (program_type IN ('project', 'business')),
  pillar_id           integer NOT NULL REFERENCES pillar (pillar_id),
  description         text NOT NULL,
  province_id         integer NOT NULL REFERENCES province (province_id),
  location_name       varchar(100) NOT NULL,
  -- Workbook range for the Solomon Islands (approximate).
  latitude            numeric(9,6) NOT NULL CHECK (latitude BETWEEN -13 AND -5),
  longitude           numeric(9,6) NOT NULL CHECK (longitude BETWEEN 155 AND 171),
  start_date          date,
  program_status      varchar(20) CHECK (program_status IN ('planned', 'active', 'completed')),
  monthly_cost_target numeric(12,2) CHECK (monthly_cost_target >= 0),    -- SBD
  is_published        boolean NOT NULL DEFAULT false,
  -- Workbook rule: only businesses have a monthly cost target.
  CHECK (program_type = 'business' OR monthly_cost_target IS NULL)
);
CREATE INDEX IF NOT EXISTS program_pillar_idx ON program (pillar_id);
CREATE INDEX IF NOT EXISTS program_province_idx ON program (province_id);
CREATE INDEX IF NOT EXISTS program_published_idx ON program (is_published);

CREATE TABLE IF NOT EXISTS field_entry (
  entry_id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  client_uuid         uuid NOT NULL UNIQUE,              -- made on the phone: a retried sync never duplicates
  program_id          integer NOT NULL REFERENCES program (program_id),
  entry_type_id       integer NOT NULL REFERENCES entry_type (entry_type_id),
  entry_date          date NOT NULL,                     -- "not in the future" is checked by the app
  location_source     varchar(10) NOT NULL DEFAULT 'gps' CHECK (location_source IN ('gps', 'program')),
  gps_error           varchar(20) CHECK (gps_error IN ('permission_denied', 'unavailable', 'timeout', 'unsupported')),
  latitude            numeric(9,6) CHECK (latitude BETWEEN -90 AND 90),
  longitude           numeric(9,6) CHECK (longitude BETWEEN -180 AND 180),
  gps_accuracy_m      numeric(7,1) CHECK (gps_accuracy_m >= 0 AND gps_accuracy_m <= 100),  -- brief: must be <= 100 m to save
  gps_captured_at     timestamptz,
  place_name          varchar(150),                      -- filled after sync by reverse geocoding (optional)
  note                text,
  recorded_by_user_id integer NOT NULL REFERENCES staff_user (user_id),
  review_status_id    integer NOT NULL REFERENCES review_status (review_status_id),  -- app sets "Pending"
  reviewed_by_user_id integer REFERENCES staff_user (user_id),
  reviewed_at         timestamptz,
  review_note         text,
  device_created_at   timestamptz NOT NULL,
  synced_at           timestamptz NOT NULL DEFAULT now(),
  version_no          integer NOT NULL DEFAULT 1 CHECK (version_no >= 1),
  -- Workbook rule: a GPS entry has all four GPS facts and no error; a program-location fallback
  -- has none of them and records WHY the GPS failed.
  CHECK (
    (location_source = 'gps'
       AND latitude IS NOT NULL AND longitude IS NOT NULL
       AND gps_accuracy_m IS NOT NULL AND gps_captured_at IS NOT NULL
       AND gps_error IS NULL)
    OR
    (location_source = 'program'
       AND latitude IS NULL AND longitude IS NULL
       AND gps_accuracy_m IS NULL AND gps_captured_at IS NULL
       AND gps_error IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS field_entry_program_idx ON field_entry (program_id);
CREATE INDEX IF NOT EXISTS field_entry_type_idx ON field_entry (entry_type_id);
CREATE INDEX IF NOT EXISTS field_entry_review_status_idx ON field_entry (review_status_id);
CREATE INDEX IF NOT EXISTS field_entry_recorded_by_idx ON field_entry (recorded_by_user_id);
CREATE INDEX IF NOT EXISTS field_entry_reviewed_by_idx ON field_entry (reviewed_by_user_id);
CREATE INDEX IF NOT EXISTS field_entry_entry_date_idx ON field_entry (entry_date);

CREATE TABLE IF NOT EXISTS entry_metric (                -- one row per entry per metric
  entry_id       integer NOT NULL REFERENCES field_entry (entry_id) ON DELETE CASCADE,
  metric_type_id integer NOT NULL REFERENCES metric_type (metric_type_id),
  metric_value   numeric(12,2) NOT NULL CHECK (metric_value >= 0),
  PRIMARY KEY (entry_id, metric_type_id)
);
CREATE INDEX IF NOT EXISTS entry_metric_type_idx ON entry_metric (metric_type_id);

CREATE TABLE IF NOT EXISTS entry_version (               -- Thin scope
  version_id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entry_id            integer NOT NULL REFERENCES field_entry (entry_id),
  version_num         integer NOT NULL CHECK (version_num >= 1),
  edited_by_user_id   integer NOT NULL REFERENCES staff_user (user_id),
  edited_at           timestamptz NOT NULL DEFAULT now(),
  is_conflict         boolean NOT NULL DEFAULT false,
  resolved_by_user_id integer REFERENCES staff_user (user_id),
  resolved_at         timestamptz,
  is_chosen           boolean,                           -- NULL until a conflict is resolved
  data_snapshot       jsonb NOT NULL                     -- stored and restored whole, never queried by parts
);
CREATE INDEX IF NOT EXISTS entry_version_entry_idx ON entry_version (entry_id);
CREATE INDEX IF NOT EXISTS entry_version_edited_by_idx ON entry_version (edited_by_user_id);
CREATE INDEX IF NOT EXISTS entry_version_resolved_by_idx ON entry_version (resolved_by_user_id);

CREATE TABLE IF NOT EXISTS photo (
  photo_id      integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  file_path     varchar(255) NOT NULL,                   -- S3 key, never the image bytes
  entry_id      integer REFERENCES field_entry (entry_id),   -- NULL for photos uploaded in admin
  thumb_path    varchar(255),
  photo_uuid    varchar(64) NOT NULL UNIQUE,             -- made on the phone so a retried upload never duplicates
  bytes         integer NOT NULL CHECK (bytes >= 0),
  width_px      integer NOT NULL CHECK (width_px > 0),
  height_px     integer NOT NULL CHECK (height_px > 0),
  latitude      numeric(9,6),                            -- NULL = same as the entry's GPS
  longitude     numeric(9,6),
  withdrawn_at  timestamptz,
  alt_text      varchar(250),
  caption       text,
  -- Fail closed: if nobody says otherwise a photo is assumed to show people (so it needs consent).
  shows_people  boolean NOT NULL DEFAULT true,
  shows_minor   boolean NOT NULL DEFAULT false,
  upload_status varchar(20) NOT NULL DEFAULT 'queued'
                CHECK (upload_status IN ('queued', 'uploading', 'uploaded', 'failed')),
  taken_at      timestamptz NOT NULL,
  CHECK (NOT shows_minor OR shows_people)                -- a minor in the photo means people are shown
);
CREATE INDEX IF NOT EXISTS photo_entry_idx ON photo (entry_id);
CREATE INDEX IF NOT EXISTS photo_upload_status_idx ON photo (upload_status);

CREATE TABLE IF NOT EXISTS consent (
  consent_id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  person_first          varchar(80) NOT NULL,
  person_last           varchar(80) NOT NULL,
  consented_at          timestamptz NOT NULL DEFAULT now(),
  is_minor              boolean NOT NULL DEFAULT false,
  guardian_first        varchar(80),
  guardian_last         varchar(80),
  guardian_relationship varchar(50),
  consent_method        varchar(20) NOT NULL CHECK (consent_method IN ('verbal', 'signed paper', 'in-app')),
  recorded_by_user_id   integer NOT NULL REFERENCES staff_user (user_id),
  withdrawn_at          timestamptz,
  withdrawn_by_user_id  integer REFERENCES staff_user (user_id),
  withdrawal_reason     text,
  -- Workbook rule: a guardian name is required when the person is a minor.
  CHECK (NOT is_minor OR (btrim(coalesce(guardian_first, '')) <> '' AND btrim(coalesce(guardian_last, '')) <> '')),
  -- Withdrawal details only exist on a withdrawn consent.
  CHECK (withdrawn_at IS NOT NULL OR (withdrawn_by_user_id IS NULL AND withdrawal_reason IS NULL))
);
CREATE INDEX IF NOT EXISTS consent_recorded_by_idx ON consent (recorded_by_user_id);
CREATE INDEX IF NOT EXISTS consent_withdrawn_by_idx ON consent (withdrawn_by_user_id);
-- Fuzzy name search for "withdraw consent for this person" (workbook note).
CREATE INDEX IF NOT EXISTS consent_person_last_trgm_idx ON consent USING gin (person_last gin_trgm_ops);
CREATE INDEX IF NOT EXISTS consent_person_first_trgm_idx ON consent USING gin (person_first gin_trgm_ops);

CREATE TABLE IF NOT EXISTS photo_consent (
  photo_id   integer NOT NULL REFERENCES photo (photo_id) ON DELETE CASCADE,
  consent_id integer NOT NULL REFERENCES consent (consent_id),
  PRIMARY KEY (photo_id, consent_id)
);
CREATE INDEX IF NOT EXISTS photo_consent_consent_idx ON photo_consent (consent_id);

CREATE TABLE IF NOT EXISTS story (
  story_id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  story_title         varchar(150) NOT NULL,
  body                text NOT NULL,
  program_id          integer REFERENCES program (program_id),   -- optional since 12-04 (migration 004)
  pillar_id           integer REFERENCES pillar (pillar_id),     -- the pillar page the story shows under (12-04)
  entry_id            integer REFERENCES field_entry (entry_id),
  status              varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'withdrawn')),
  published_by_user_id integer REFERENCES staff_user (user_id),
  published_at        timestamptz,
  withdrawn_at        timestamptz,
  CHECK (status <> 'published' OR (published_at IS NOT NULL AND published_by_user_id IS NOT NULL)),
  CHECK (status <> 'withdrawn' OR withdrawn_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS story_program_idx ON story (program_id);
CREATE INDEX IF NOT EXISTS story_entry_idx ON story (entry_id);
CREATE INDEX IF NOT EXISTS story_published_by_idx ON story (published_by_user_id);
CREATE INDEX IF NOT EXISTS story_status_idx ON story (status);

CREATE INDEX IF NOT EXISTS story_pillar_idx ON story (pillar_id);

-- Photos picked from approved field reports for a story (12-04, migration 004).
CREATE TABLE IF NOT EXISTS story_photo (
  story_id integer NOT NULL REFERENCES story (story_id) ON DELETE CASCADE,
  photo_id integer NOT NULL REFERENCES photo (photo_id) ON DELETE CASCADE,
  PRIMARY KEY (story_id, photo_id)
);
CREATE INDEX IF NOT EXISTS story_photo_photo_idx ON story_photo (photo_id);

CREATE TABLE IF NOT EXISTS story_consent (
  story_id   integer NOT NULL REFERENCES story (story_id) ON DELETE CASCADE,
  consent_id integer NOT NULL REFERENCES consent (consent_id),
  PRIMARY KEY (story_id, consent_id)
);
CREATE INDEX IF NOT EXISTS story_consent_consent_idx ON story_consent (consent_id);

-- ---------------------------------------------------------------------------------------------
-- WEBSITE CONTENT
-- ---------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS page (
  page_id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug                 varchar(80) NOT NULL UNIQUE,
  title                varchar(150) NOT NULL,
  body                 text NOT NULL,
  status               varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  updated_by_user_id   integer NOT NULL REFERENCES staff_user (user_id),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  published_by_user_id integer REFERENCES staff_user (user_id),
  published_at         timestamptz,
  CHECK (status <> 'published' OR (published_at IS NOT NULL AND published_by_user_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS page_updated_by_idx ON page (updated_by_user_id);
CREATE INDEX IF NOT EXISTS page_published_by_idx ON page (published_by_user_id);

CREATE TABLE IF NOT EXISTS content_version (             -- Thin scope: history for pages, stories and business profiles
  version_id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  page_id              integer REFERENCES page (page_id),
  story_id             integer REFERENCES story (story_id),
  program_id           integer REFERENCES program (program_id),
  version_num          integer NOT NULL CHECK (version_num >= 1),
  status               varchar(20) NOT NULL CHECK (status IN ('draft', 'published')),
  saved_by_user_id     integer NOT NULL REFERENCES staff_user (user_id),
  saved_at             timestamptz NOT NULL DEFAULT now(),
  published_by_user_id integer REFERENCES staff_user (user_id),
  published_at         timestamptz,
  body_snapshot        jsonb NOT NULL,                   -- {"title": ..., "body": ...} as saved in this version
  -- Workbook rule: a version belongs to exactly one of page / story / program.
  CHECK (num_nonnulls(page_id, story_id, program_id) = 1)
);
CREATE INDEX IF NOT EXISTS content_version_page_idx ON content_version (page_id);
CREATE INDEX IF NOT EXISTS content_version_story_idx ON content_version (story_id);
CREATE INDEX IF NOT EXISTS content_version_program_idx ON content_version (program_id);
CREATE INDEX IF NOT EXISTS content_version_saved_by_idx ON content_version (saved_by_user_id);
CREATE INDEX IF NOT EXISTS content_version_published_by_idx ON content_version (published_by_user_id);

CREATE TABLE IF NOT EXISTS team_member (                 -- public profile, deliberately NOT linked to staff_user
  member_id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  first_name        varchar(80) NOT NULL,
  last_name         varchar(80) NOT NULL,
  role_title        varchar(100) NOT NULL,
  member_group      varchar(20) NOT NULL CHECK (member_group IN ('board', 'leadership', 'staff')),
  bio               text,
  photo_path        varchar(255),
  is_public_contact boolean NOT NULL DEFAULT false,
  contact_topics    text,
  public_email      varchar(254),
  sort_order        smallint,
  CHECK (NOT is_public_contact OR public_email IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS document (
  document_id  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title        varchar(150) NOT NULL,
  doc_type_id  integer NOT NULL REFERENCES doc_type (doc_type_id),
  period_year  smallint, -- NULL for standing public records such as registration and policies
  file_path    varchar(255) NOT NULL,
  is_published boolean NOT NULL DEFAULT false,
  published_at timestamptz
);
CREATE INDEX IF NOT EXISTS document_type_idx ON document (doc_type_id);

CREATE TABLE IF NOT EXISTS spending (                    -- by fiscal year, not month
  spending_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  fiscal_year smallint NOT NULL,
  category    varchar(100) NOT NULL,
  pillar_id   integer REFERENCES pillar (pillar_id),     -- NULL for administration
  amount_usd  numeric(12,2) NOT NULL CHECK (amount_usd >= 0)
);
CREATE INDEX IF NOT EXISTS spending_pillar_idx ON spending (pillar_id);

-- ---------------------------------------------------------------------------------------------
-- UNIVERSITY PROJECT BOARD (public listings; tables also support a formal application workflow)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS open_problem (
  problem_id     integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title          varchar(150) NOT NULL,
  pillar_id      integer REFERENCES pillar (pillar_id),
  description    text NOT NULL,
  status         varchar(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  posted_at      timestamptz NOT NULL DEFAULT now(),
  apply_by       date,
  funding_amount numeric(12,2) CHECK (funding_amount >= 0)   -- USD
);
CREATE INDEX IF NOT EXISTS open_problem_pillar_idx ON open_problem (pillar_id);

CREATE TABLE IF NOT EXISTS application (
  application_id  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  problem_id      integer NOT NULL REFERENCES open_problem (problem_id),
  lead_contact_id integer NOT NULL REFERENCES contact (contact_id),
  proposal        text NOT NULL,
  attachment_path varchar(255),
  submitted_at    timestamptz NOT NULL DEFAULT now(),
  status          varchar(20) NOT NULL DEFAULT 'submitted'
                  CHECK (status IN ('submitted', 'under review', 'approved', 'rejected'))
);
CREATE INDEX IF NOT EXISTS application_problem_idx ON application (problem_id);
CREATE INDEX IF NOT EXISTS application_lead_contact_idx ON application (lead_contact_id);

CREATE TABLE IF NOT EXISTS application_member (
  member_id      integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  application_id integer NOT NULL REFERENCES application (application_id),
  member_num     integer NOT NULL CHECK (member_num >= 1),
  first_name     varchar(50) NOT NULL,
  last_name      varchar(50) NOT NULL,
  UNIQUE (application_id, member_num)
);

CREATE TABLE IF NOT EXISTS rubric_criterion (
  criterion_id   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  criterion_name varchar(100) NOT NULL UNIQUE,
  description    text,
  max_points     smallint NOT NULL CHECK (max_points > 0)
);

CREATE TABLE IF NOT EXISTS application_score (
  application_id   integer NOT NULL REFERENCES application (application_id),
  criterion_id     integer NOT NULL REFERENCES rubric_criterion (criterion_id),
  reviewer_user_id integer NOT NULL REFERENCES staff_user (user_id),
  score            smallint NOT NULL CHECK (score >= 0),   -- "<= max_points" is checked by the app (needs another table)
  comment          text,
  scored_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (application_id, criterion_id, reviewer_user_id)
);
CREATE INDEX IF NOT EXISTS application_score_criterion_idx ON application_score (criterion_id);
CREATE INDEX IF NOT EXISTS application_score_reviewer_idx ON application_score (reviewer_user_id);

CREATE TABLE IF NOT EXISTS milestone (
  milestone_id   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  application_id integer NOT NULL REFERENCES application (application_id),
  milestone_num  integer NOT NULL CHECK (milestone_num >= 1),
  title          varchar(150) NOT NULL,
  due_date       date NOT NULL,
  amount         numeric(12,2) NOT NULL CHECK (amount >= 0),
  status         varchar(20) NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'report submitted', 'released')),
  released_at    timestamptz,
  UNIQUE (application_id, milestone_num),
  CHECK (status <> 'released' OR released_at IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS progress_report (
  report_id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  milestone_id        integer NOT NULL REFERENCES milestone (milestone_id),
  report_num          integer NOT NULL CHECK (report_num >= 1),
  body                text NOT NULL,
  file_path           varchar(255),
  submitted_at        timestamptz NOT NULL DEFAULT now(),
  approved_by_user_id integer REFERENCES staff_user (user_id),
  approved_at         timestamptz,
  UNIQUE (milestone_id, report_num)
);
CREATE INDEX IF NOT EXISTS progress_report_approved_by_idx ON progress_report (approved_by_user_id);

-- ---------------------------------------------------------------------------------------------
-- AUDIT AND AI
-- ---------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit_log (
  audit_id    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     integer REFERENCES staff_user (user_id),   -- NULL for actions with no signed-in user (e.g. failed login)
  occurred_at timestamptz NOT NULL DEFAULT now(),
  action      varchar(20) NOT NULL
              CHECK (action IN ('create', 'update', 'delete', 'publish', 'withdraw', 'export', 'login')),
  -- Polymorphic reference (workbook decision): points at a row in any table and is deliberately NOT a
  -- foreign key, so history survives the record. The list is every table staff can change.
  table_name  varchar(40) NOT NULL CHECK (table_name IN (
    'contact', 'contact_note', 'additional_contact', 'inquiry', 'inquiry_pillar', 'inquiry_support_type',
    'organization', 'program', 'field_entry', 'entry_metric', 'entry_version', 'photo', 'consent', 'story',
    'page', 'content_version', 'team_member', 'document', 'spending', 'gift', 'open_problem', 'application',
    'application_member', 'application_score', 'milestone', 'progress_report', 'staff_user', 'ai_draft',
    'triage_override', 'donor_update',
    'pillar', 'inquiry_type', 'support_type', 'giving_range', 'crm_status', 'contact_type', 'org_type',
    'country', 'province', 'role', 'entry_type', 'review_status', 'metric_type', 'doc_type', 'email_type')),
  record_id   bigint,                                    -- NULL for bulk actions such as a CSV export
  details     jsonb                                      -- old and new values
);
CREATE INDEX IF NOT EXISTS audit_log_user_idx ON audit_log (user_id);
CREATE INDEX IF NOT EXISTS audit_log_occurred_at_idx ON audit_log (occurred_at);
CREATE INDEX IF NOT EXISTS audit_log_record_idx ON audit_log (table_name, record_id);

CREATE TABLE IF NOT EXISTS ai_triage (
  triage_id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  inquiry_id              integer NOT NULL REFERENCES inquiry (inquiry_id),
  suggested_type_id       integer REFERENCES inquiry_type (inquiry_type_id),
  suggested_pillar_id     integer REFERENCES pillar (pillar_id),
  likely_value            varchar(10) CHECK (likely_value IN ('low', 'medium', 'high')),
  spam_flag               boolean,
  suggested_owner_user_id integer REFERENCES staff_user (user_id),
  triage_status           varchar(20) NOT NULL CHECK (triage_status IN ('triaged', 'not triaged', 'failed')),
  model_name              varchar(60),
  triaged_at              timestamptz
);
CREATE INDEX IF NOT EXISTS ai_triage_inquiry_idx ON ai_triage (inquiry_id);
CREATE INDEX IF NOT EXISTS ai_triage_type_idx ON ai_triage (suggested_type_id);
CREATE INDEX IF NOT EXISTS ai_triage_pillar_idx ON ai_triage (suggested_pillar_id);
CREATE INDEX IF NOT EXISTS ai_triage_owner_idx ON ai_triage (suggested_owner_user_id);

CREATE TABLE IF NOT EXISTS triage_override (
  override_id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  triage_id             integer NOT NULL REFERENCES ai_triage (triage_id),
  field_name            varchar(40) NOT NULL,
  ai_value              varchar(100),
  staff_value           varchar(100),
  overridden_by_user_id integer NOT NULL REFERENCES staff_user (user_id),
  overridden_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS triage_override_triage_idx ON triage_override (triage_id);
CREATE INDEX IF NOT EXISTS triage_override_user_idx ON triage_override (overridden_by_user_id);

CREATE TABLE IF NOT EXISTS ai_draft (
  draft_id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  inquiry_id          integer NOT NULL REFERENCES inquiry (inquiry_id),
  draft_text          text NOT NULL,
  final_text          text,
  approved_by_user_id integer REFERENCES staff_user (user_id),
  sent_at             timestamptz,
  -- Brief: AI drafts are never sent without a human approving them.
  CHECK (sent_at IS NULL OR approved_by_user_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS ai_draft_inquiry_idx ON ai_draft (inquiry_id);
CREATE INDEX IF NOT EXISTS ai_draft_approved_by_idx ON ai_draft (approved_by_user_id);

CREATE TABLE IF NOT EXISTS donor_update (                -- Later scope
  update_id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  period_start        date NOT NULL,
  period_end          date NOT NULL,
  draft_body          text NOT NULL,
  status              varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'sent')),
  approved_by_user_id integer REFERENCES staff_user (user_id),
  approved_at         timestamptz,
  CHECK (period_end >= period_start)
);
CREATE INDEX IF NOT EXISTS donor_update_approved_by_idx ON donor_update (approved_by_user_id);

CREATE TABLE IF NOT EXISTS donor_update_source (
  update_id    integer NOT NULL REFERENCES donor_update (update_id) ON DELETE CASCADE,
  entry_id     integer NOT NULL REFERENCES field_entry (entry_id),
  figure_label varchar(100) NOT NULL,
  PRIMARY KEY (update_id, entry_id)
);
CREATE INDEX IF NOT EXISTS donor_update_source_entry_idx ON donor_update_source (entry_id);

CREATE TABLE IF NOT EXISTS ai_call_log (
  call_id    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  called_at  timestamptz NOT NULL DEFAULT now(),
  purpose    varchar(60) NOT NULL,
  service    varchar(40) NOT NULL,
  tokens_in  integer NOT NULL CHECK (tokens_in >= 0),
  tokens_out integer NOT NULL CHECK (tokens_out >= 0),
  cost_usd   numeric(10,4) NOT NULL CHECK (cost_usd >= 0),
  succeeded  boolean NOT NULL
);

CREATE TABLE IF NOT EXISTS contact_update_link (         -- Later scope: only the SHA-256 hash of the token is stored
  link_id    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash char(64) NOT NULL UNIQUE,
  inquiry_id integer NOT NULL REFERENCES inquiry (inquiry_id),
  sent_at    timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,                       -- 7 days after sent_at
  used_at    timestamptz,                                -- single use
  CHECK (expires_at > sent_at)
);
CREATE INDEX IF NOT EXISTS contact_update_link_inquiry_idx ON contact_update_link (inquiry_id);

-- ---------------------------------------------------------------------------------------------
-- SESSIONS. connect-pg-simple stores login sessions here. It is not on the ERD, but the app can't
-- create it (srac_app has no DDL), so it is created with the rest of the schema.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "session" (
  "sid"    varchar NOT NULL COLLATE "default" PRIMARY KEY,
  "sess"   json NOT NULL,
  "expire" timestamp(6) NOT NULL
);
CREATE INDEX IF NOT EXISTS "IDX_session_expire" ON "session" ("expire");

-- ---------------------------------------------------------------------------------------------
-- VIEWS (calculated, never stored)
-- ---------------------------------------------------------------------------------------------
-- photo_publishable (defense decision #9). A photo may appear on the public site only when:
--   * it is uploaded and not withdrawn, AND
--   * its field entry exists and is Approved, AND
--   * EITHER it shows no people, OR it has at least one linked consent, none of them withdrawn,
--     every minor consent has a guardian, and (if shows_minor) at least one consent is for a minor.
-- The reviewer still has to check nobody in the photo was missed.
CREATE OR REPLACE VIEW photo_publishable AS
SELECT
  p.photo_id,
  (
    p.upload_status = 'uploaded'
    AND p.withdrawn_at IS NULL
    AND COALESCE(lower(rs.status_name) = 'approved', false)
    AND (
      NOT p.shows_people
      OR (
        EXISTS (SELECT 1 FROM photo_consent pc WHERE pc.photo_id = p.photo_id)
        AND NOT EXISTS (
          SELECT 1 FROM photo_consent pc JOIN consent c ON c.consent_id = pc.consent_id
          WHERE pc.photo_id = p.photo_id
            AND (c.withdrawn_at IS NOT NULL
                 OR (c.is_minor AND (c.guardian_first IS NULL OR c.guardian_last IS NULL)))
        )
        AND (
          NOT p.shows_minor
          OR EXISTS (
            SELECT 1 FROM photo_consent pc JOIN consent c ON c.consent_id = pc.consent_id
            WHERE pc.photo_id = p.photo_id AND c.is_minor
          )
        )
      )
    )
  ) AS is_publishable
FROM photo p
LEFT JOIN field_entry fe ON fe.entry_id = p.entry_id
LEFT JOIN review_status rs ON rs.review_status_id = fe.review_status_id;

-- ---------------------------------------------------------------------------------------------
-- AUDIT LOG IS APPEND-ONLY for the app (01-roles.sql's closing note). Skipped when the role is
-- absent (local databases).
-- ---------------------------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'srac_app') THEN
    REVOKE UPDATE, DELETE ON audit_log FROM srac_app;
  END IF;
END
$$;

-- Go back to the login role so a following command in the same session isn't surprised.
RESET ROLE;
