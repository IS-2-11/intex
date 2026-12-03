-- SR&C lookup data (IS 402 / DB-03). Values come from the workbook's Lookups tab and the lookup
-- tables on its "3NF w IDs" tab. Safe to run again: every insert is ON CONFLICT DO NOTHING on the
-- UNIQUE name column. (Re-runs may skip some identity numbers; that is harmless.)
--
-- This file contains NO people and no sample business data, only dropdown values. Put test data in
-- the tests, not here.
--
-- Run it after schema.sql, as srac_admin (it switches to srac_owner for you, like schema.sql does).

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'srac_owner') THEN
    PERFORM set_config('role', 'srac_owner', false);
  END IF;
END
$$;

-- Pillars. summary/goals are the database team's DRAFT wording (workbook sample rows): SR&C must
-- confirm them before they are shown as facts on the public site.
INSERT INTO pillar (pillar_name, slug, summary, goals) VALUES
  ('Education',          'education',   'Schooling and literacy',           'Every child reading by age 8'),
  ('Basic human needs',  'basic-needs', 'Clean water and shelter',          'Safe water within 15 minutes of every home served'),
  ('Job creation',       'jobs',        'A job first, then a business',     'Businesses that pay their own costs within 3 years')
ON CONFLICT (pillar_name) DO NOTHING;

INSERT INTO inquiry_type (type_name) VALUES
  ('Donor'), ('Funder'), ('University'), ('Business'), ('Volunteer/mentor'), ('Other')
ON CONFLICT (type_name) DO NOTHING;

INSERT INTO support_type (support_name) VALUES
  ('Funding'), ('Student projects'), ('Mentoring'), ('Expertise'), ('In-kind')
ON CONFLICT (support_name) DO NOTHING;

-- Giving bands are an ASSUMPTION (the brief gives none); SR&C may change them.
INSERT INTO giving_range (range_label, min_usd, max_usd) VALUES
  ('Under $100',      0,     99),
  ('$100–$999',       100,   999),
  ('$1,000–$9,999',   1000,  9999),
  ('$10,000–$49,999', 10000, 49999),
  ('$50,000+',        50000, NULL)
ON CONFLICT (range_label) DO NOTHING;

INSERT INTO crm_status (status_name, sort_order) VALUES
  ('New', 1), ('Contacted', 2), ('In conversation', 3), ('Partner/Donor', 4), ('Closed', 5)
ON CONFLICT (status_name) DO NOTHING;

INSERT INTO contact_type (type_name) VALUES
  ('Donor'), ('Funder'), ('Partner'), ('University'), ('Business'), ('Inquirer'), ('Volunteer/mentor')
ON CONFLICT (type_name) DO NOTHING;

INSERT INTO org_type (type_name) VALUES
  ('University'), ('NGO'), ('Business'), ('Foundation'), ('Government'), ('Church'), ('Other')
ON CONFLICT (type_name) DO NOTHING;

-- Countries: a short list for the inquiry form (the workbook seeds 3; this adds the places donors,
-- partner universities and Pacific neighbours are most likely to be in). Add more here as needed.
INSERT INTO country (country_name, iso_code) VALUES
  ('United States',    'US'),
  ('Solomon Islands',  'SB'),
  ('Australia',        'AU'),
  ('New Zealand',      'NZ'),
  ('Canada',           'CA'),
  ('United Kingdom',   'GB'),
  ('Ireland',          'IE'),
  ('Papua New Guinea', 'PG'),
  ('Fiji',             'FJ'),
  ('Vanuatu',          'VU'),
  ('Samoa',            'WS'),
  ('Tonga',            'TO'),
  ('Japan',            'JP'),
  ('South Korea',      'KR'),
  ('Singapore',        'SG'),
  ('Philippines',      'PH'),
  ('India',            'IN'),
  ('Germany',          'DE'),
  ('France',           'FR'),
  ('Netherlands',      'NL'),
  ('Switzerland',      'CH'),
  ('Sweden',           'SE'),
  ('Norway',           'NO'),
  ('Mexico',           'MX'),
  ('Brazil',           'BR'),
  ('South Africa',     'ZA'),
  ('Kenya',            'KE'),
  ('Nigeria',          'NG'),
  ('Other',            'ZZ')   -- ZZ is the ISO "user-assigned" code; lets people outside the list still submit
ON CONFLICT (country_name) DO NOTHING;

INSERT INTO province (province_name) VALUES
  ('Central'), ('Choiseul'), ('Guadalcanal'), ('Honiara'), ('Isabel'),
  ('Makira-Ulawa'), ('Malaita'), ('Rennell and Bellona'), ('Temotu'), ('Western')
ON CONFLICT (province_name) DO NOTHING;

-- 'field' is the 4th role added by the database team: field staff create entries but cannot publish.
INSERT INTO role (role_name, can_publish) VALUES
  ('admin', true), ('editor', true), ('viewer', false), ('field', false)
ON CONFLICT (role_name) DO NOTHING;

INSERT INTO entry_type (type_name) VALUES
  ('Visit'), ('People served'), ('Business metrics'), ('Story')
ON CONFLICT (type_name) DO NOTHING;

-- "Needs update" replaces the brief's "rejected" (decided 2026-12-01).
INSERT INTO review_status (status_name) VALUES
  ('Pending'), ('Approved'), ('Needs update')
ON CONFLICT (status_name) DO NOTHING;

-- Hours are per month and money is Solomon dollars (workbook assumptions on the Open Questions tab).
INSERT INTO metric_type (metric_name, unit) VALUES
  ('people_served',   'people'),
  ('employees',       'people'),
  ('hours_worked',    'hours / month'),
  ('monthly_revenue', 'SBD'),
  ('monthly_costs',   'SBD')
ON CONFLICT (metric_name) DO NOTHING;

INSERT INTO doc_type (type_name, requires_reporting_year) VALUES
  ('Annual report', true), ('Governance', false), ('Financial', true), ('Bylaws', false), ('Other', false),
  ('Audited financial statements', true), ('Reviewed financial statements', true), ('Annual regulatory filing', true),
  ('Form 990', true), ('Form 990-EZ', true), ('Form 990-PF', true), ('Form 990-N', true), ('Form 990-T', true),
  ('Tax exemption application', false), ('Tax exemption letter and correspondence', false),
  ('Registration and tax status', false), ('Board roster and affiliations', false),
  ('Conflict of interest policy', false), ('Executive compensation policy', false),
  ('Financial policy and internal controls', false), ('Expense reimbursement policy', false),
  ('Whistleblower policy', false), ('Use of funds and donor reporting', false), ('Candid profile', false)
ON CONFLICT (type_name) DO NOTHING;

INSERT INTO email_type (type_name) VALUES
  ('Auto-reply'), ('Owner notification'), ('Staff reply'), ('Donor update')
ON CONFLICT (type_name) DO NOTHING;

RESET ROLE;
