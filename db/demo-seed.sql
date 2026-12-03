-- SR&C DEMO DATA. EVERYTHING IN THIS FILE IS FAKE.
--
-- !! NEVER load this into the production database (or any shared/staging one) without the team's OK. !!
--
-- Purpose: so a teammate can run the whole app on a laptop (`npm run dev:local`) and see believable
-- programs, businesses, entries, enquiries and stories. The people, e-mail addresses (example.com /
-- example.org), organizations and numbers are invented. Place names and coordinates are real
-- Solomon Islands towns only so the maps look right; the projects and businesses are not real.
--
-- Run AFTER db/schema.sql and db/seed.sql, as srac_admin (it switches to srac_owner like they do).
-- Safe to run again: every insert is guarded (WHERE NOT EXISTS / ON CONFLICT DO NOTHING).
--
-- It also creates the four demo STAFF logins (admin@, editor@, viewer@, field@example.com) as
-- INACTIVE rows with an unusable password hash. `npm run dev:local` gives them a real password and
-- two-step sign-in secret and activates them. Loaded by anything else they cannot sign in.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'srac_owner') THEN
    PERFORM set_config('role', 'srac_owner', false);
  END IF;
END
$$;

-- ---------------------------------------------------------------------------------------------
-- Demo staff (inactive until dev-local sets a password; '!' is not a valid bcrypt hash)
-- ---------------------------------------------------------------------------------------------
INSERT INTO staff_user (email, first_name, last_name, role_id, password_hash, is_active)
SELECT v.email, v.first_name, v.last_name, r.role_id, '!demo-no-login', false
FROM (VALUES
  ('admin@example.com',  'Demo', 'Admin',  'admin'),
  ('editor@example.com', 'Demo', 'Editor', 'editor'),
  ('viewer@example.com', 'Demo', 'Viewer', 'viewer'),
  ('field@example.com',  'Demo', 'Field',  'field')
) AS v(email, first_name, last_name, role_name)
JOIN role r ON r.role_name = v.role_name
WHERE NOT EXISTS (SELECT 1 FROM staff_user u WHERE lower(u.email) = v.email);

-- ---------------------------------------------------------------------------------------------
-- Sample listings for the local university project board.
-- ---------------------------------------------------------------------------------------------
INSERT INTO open_problem (title, pillar_id, description, apply_by, funding_amount)
SELECT v.title, p.pillar_id, v.description, CURRENT_DATE + v.days_open, v.funding_amount
FROM (VALUES
  ('Design a reading activity kit (demo)', 'education',
   'Help local education volunteers put together printable reading games for after-school groups. A student team could prototype the activities and write a short guide for facilitators.',
   45, NULL),
  ('Track community water tank maintenance (demo)', 'basic-needs',
   'Work with the local team to design a simple maintenance checklist and record sheet that can be printed or used offline.',
   60, 750),
  ('Build a simple bookkeeping toolkit (demo)', 'jobs',
   'Help small-business mentors prepare plain-language worksheets for tracking sales, costs, and stock. The team could test a paper version and a spreadsheet.',
   NULL, NULL)
) AS v(title, slug, description, days_open, funding_amount)
JOIN pillar p ON p.slug = v.slug
WHERE NOT EXISTS (SELECT 1 FROM open_problem o WHERE o.title = v.title);

-- ---------------------------------------------------------------------------------------------
-- Programs: Projects and small businesses across the three pillars
-- ---------------------------------------------------------------------------------------------
INSERT INTO program (program_name, program_type, pillar_id, description, province_id, location_name,
                     latitude, longitude, start_date, program_status, monthly_cost_target, is_published)
SELECT v.program_name, v.program_type, pl.pillar_id, v.description, pr.province_id, v.location_name,
       v.latitude, v.longitude, v.start_date::date, v.program_status, v.monthly_cost_target::numeric, v.is_published
FROM (VALUES
  ('Reading Circles (demo)', 'project', 'Education',
   '[Demo] After-school reading circles run by trained volunteers in a village school near Auki. Invented example content.',
   'Malaita', 'Demo village near Auki', -8.767600, 160.703400, '2026-02-02', 'active', NULL, true),
  ('Clean Water Taps (demo)', 'project', 'Basic human needs',
   '[Demo] Gravity-fed water taps for a cluster of homes outside Kirakira. Invented example content.',
   'Makira-Ulawa', 'Demo hamlet near Kirakira', -10.454000, 161.923000, '2026-03-16', 'active', NULL, true),
  ('Safe Shelter Rebuild (demo)', 'project', 'Basic human needs',
   '[Demo] Rebuilding cyclone-damaged family shelters on Lata. Planned, not started. Invented example content.',
   'Temotu', 'Demo settlement, Lata', -10.717000, 165.796000, '2027-01-11', 'planned', NULL, false),
  ('School Garden Pilot (demo)', 'project', 'Education',
   '[Demo] Plan a school garden with teachers and draft simple activities for students to learn about local food crops.',
   'Malaita', 'Demo school near Auki', -8.767600, 160.703400, NULL, 'planned', NULL, true),
  ('Community Tool Library Idea (demo)', 'project', 'Job creation',
   '[Demo] Explore whether a shared tool library would help local tradespeople and what it would take to organize one.',
   'Isabel', 'Demo community near Buala', -8.145000, 159.591000, NULL, NULL, NULL, true),
  ('Coconut Oil Co-op (demo)', 'business', 'Job creation',
   '[Demo] A small group pressing and selling virgin coconut oil from Buala. Invented example business.',
   'Isabel', 'Demo workshop, Buala', -8.145000, 159.591000, '2026-01-12', 'active', 12000.00, true),
  ('Sewing Studio (demo)', 'business', 'Job creation',
   '[Demo] School uniforms and market bags made by a women-led studio on the edge of Honiara. Invented example business.',
   'Guadalcanal', 'Demo studio, Honiara outskirts', -9.438000, 159.950000, '2025-11-03', 'active', 8500.00, true),
  ('Fish Drying Shed (demo)', 'business', 'Job creation',
   '[Demo] A solar fish-drying shed that lets a fishing group sell through the dry season. Invented example business.',
   'Western', 'Demo shed near Gizo', -8.103000, 156.840000, '2026-04-06', 'active', 6000.00, false)
) AS v(program_name, program_type, pillar_name, description, province_name, location_name,
       latitude, longitude, start_date, program_status, monthly_cost_target, is_published)
JOIN pillar pl ON pl.pillar_name = v.pillar_name
JOIN province pr ON pr.province_name = v.province_name
WHERE NOT EXISTS (SELECT 1 FROM program p WHERE p.program_name = v.program_name);

-- ---------------------------------------------------------------------------------------------
-- Field entries (15): mixed review states, dates over roughly the last 3 months.
-- GPS entries carry all four GPS facts; "program" entries record why the GPS failed.
-- Entry types and metrics follow the app's rules (People served -> people_served;
-- Business metrics -> employees / hours_worked / monthly_revenue / monthly_costs).
-- ---------------------------------------------------------------------------------------------
INSERT INTO field_entry (client_uuid, program_id, entry_type_id, entry_date, location_source, gps_error,
                         latitude, longitude, gps_accuracy_m, gps_captured_at, note,
                         recorded_by_user_id, review_status_id, reviewed_by_user_id, reviewed_at, review_note,
                         device_created_at, version_no)
SELECT v.client_uuid::uuid, p.program_id, et.entry_type_id, (current_date - v.days_ago),
       v.location_source, v.gps_error, v.lat::numeric, v.lon::numeric, v.acc::numeric,
       CASE WHEN v.location_source = 'gps' THEN (current_date - v.days_ago) + time '10:15' END,
       v.note, fu.user_id, rs.review_status_id,
       CASE WHEN v.status <> 'Pending' THEN ru.user_id END,
       CASE WHEN v.status <> 'Pending' THEN (current_date - v.days_ago) + interval '2 days 14 hours' END,
       v.review_note,
       (current_date - v.days_ago) + time '10:20', 1
FROM (VALUES
  ('dddddddd-0000-4000-8000-000000000001', 'Reading Circles (demo)',    'Visit',            84, 'gps',     NULL,          -8.7671, 160.7029,  8.5, 'First circle of the term. 12 children, good attendance.', 'Approved',     NULL),
  ('dddddddd-0000-4000-8000-000000000002', 'Reading Circles (demo)',    'People served',    70, 'gps',     NULL,          -8.7674, 160.7036, 12.0, 'Counted children who took home a book.',                  'Approved',     NULL),
  ('dddddddd-0000-4000-8000-000000000003', 'Reading Circles (demo)',    'People served',    35, 'program', 'unavailable', NULL,    NULL,    NULL, 'No GPS signal under the roof. Used the project location.',     'Approved',     NULL),
  ('dddddddd-0000-4000-8000-000000000004', 'Reading Circles (demo)',    'Story',            14, 'gps',     NULL,          -8.7677, 160.7031, 15.0, 'A parent told us how reading together changed bedtime.',      'Pending',      NULL),
  ('dddddddd-0000-4000-8000-000000000005', 'Clean Water Taps (demo)',   'Visit',            78, 'gps',     NULL,         -10.4538, 161.9235,  6.0, 'Checked the tank and pipe route with the village committee.', 'Approved',    NULL),
  ('dddddddd-0000-4000-8000-000000000006', 'Clean Water Taps (demo)',   'People served',    42, 'gps',     NULL,         -10.4541, 161.9228,  9.5, 'Three taps now running; households counted at the tap.',    'Approved',    NULL),
  ('dddddddd-0000-4000-8000-000000000007', 'Clean Water Taps (demo)',   'People served',     9, 'program', 'permission_denied', NULL, NULL, NULL, 'Phone location was switched off. Count looks high, please check.', 'Needs update', 'Please confirm the number of households and re-check the total.'),
  ('dddddddd-0000-4000-8000-000000000008', 'Safe Shelter Rebuild (demo)','Visit',          21, 'gps',     NULL,         -10.7168, 165.7957, 20.0, 'Site survey with the settlement leader. Nothing built yet.',  'Pending',     NULL),
  ('dddddddd-0000-4000-8000-000000000009', 'Coconut Oil Co-op (demo)',  'Business metrics', 80, 'gps',     NULL,          -8.1452, 159.5908, 10.0, 'Month-end figures, first month of pressing.',               'Approved',    NULL),
  ('dddddddd-0000-4000-8000-000000000010', 'Coconut Oil Co-op (demo)',  'Business metrics', 50, 'gps',     NULL,          -8.1449, 159.5912, 11.0, 'Month-end figures. Sales to the market improved.',          'Approved',    NULL),
  ('dddddddd-0000-4000-8000-000000000011', 'Coconut Oil Co-op (demo)',  'Business metrics', 19, 'gps',     NULL,          -8.1451, 159.5909,  7.0, 'Month-end figures. A new press raised output.',             'Pending',     NULL),
  ('dddddddd-0000-4000-8000-000000000012', 'Sewing Studio (demo)',      'Business metrics', 60, 'gps',     NULL,          -9.4382, 159.9497, 14.0, 'Month-end figures. Uniform orders started.',                'Approved',    NULL),
  ('dddddddd-0000-4000-8000-000000000013', 'Sewing Studio (demo)',      'Business metrics', 12, 'program', 'timeout',     NULL,    NULL,    NULL, 'GPS timed out indoors. Revenue figure needs a second look.',    'Needs update', 'Revenue is higher than the receipts we saw. Please re-check.'),
  ('dddddddd-0000-4000-8000-000000000014', 'Fish Drying Shed (demo)',   'Business metrics', 28, 'gps',     NULL,          -8.1033, 156.8397, 13.0, 'Month-end figures for the new drying shed.',                'Pending',     NULL),
  ('dddddddd-0000-4000-8000-000000000015', 'Fish Drying Shed (demo)',   'Visit',             5, 'gps',     NULL,          -8.1029, 156.8402,  9.0, 'Visited the shed; two new members joined.',                 'Pending',     NULL)
) AS v(client_uuid, program_name, type_name, days_ago, location_source, gps_error, lat, lon, acc, note, status, review_note)
JOIN program p ON p.program_name = v.program_name
JOIN entry_type et ON et.type_name = v.type_name
JOIN review_status rs ON rs.status_name = v.status
JOIN staff_user fu ON lower(fu.email) = 'field@example.com'
JOIN staff_user ru ON lower(ru.email) = 'editor@example.com'
ON CONFLICT (client_uuid) DO NOTHING;

INSERT INTO entry_metric (entry_id, metric_type_id, metric_value)
SELECT e.entry_id, mt.metric_type_id, v.val::numeric
FROM (VALUES
  ('dddddddd-0000-4000-8000-000000000002', 'people_served',     14),
  ('dddddddd-0000-4000-8000-000000000003', 'people_served',     18),
  ('dddddddd-0000-4000-8000-000000000006', 'people_served',     46),
  ('dddddddd-0000-4000-8000-000000000007', 'people_served',    460),
  ('dddddddd-0000-4000-8000-000000000009', 'employees',          3),
  ('dddddddd-0000-4000-8000-000000000009', 'hours_worked',     240),
  ('dddddddd-0000-4000-8000-000000000009', 'monthly_revenue',  4200),
  ('dddddddd-0000-4000-8000-000000000009', 'monthly_costs',    3100),
  ('dddddddd-0000-4000-8000-000000000010', 'employees',          4),
  ('dddddddd-0000-4000-8000-000000000010', 'hours_worked',     320),
  ('dddddddd-0000-4000-8000-000000000010', 'monthly_revenue',  7800),
  ('dddddddd-0000-4000-8000-000000000010', 'monthly_costs',    4600),
  ('dddddddd-0000-4000-8000-000000000011', 'employees',          5),
  ('dddddddd-0000-4000-8000-000000000011', 'hours_worked',     400),
  ('dddddddd-0000-4000-8000-000000000011', 'monthly_revenue', 10900),
  ('dddddddd-0000-4000-8000-000000000011', 'monthly_costs',    6200),
  ('dddddddd-0000-4000-8000-000000000012', 'employees',          6),
  ('dddddddd-0000-4000-8000-000000000012', 'hours_worked',     520),
  ('dddddddd-0000-4000-8000-000000000012', 'monthly_revenue',  6100),
  ('dddddddd-0000-4000-8000-000000000012', 'monthly_costs',    5200),
  ('dddddddd-0000-4000-8000-000000000013', 'employees',          7),
  ('dddddddd-0000-4000-8000-000000000013', 'hours_worked',     600),
  ('dddddddd-0000-4000-8000-000000000013', 'monthly_revenue', 19000),
  ('dddddddd-0000-4000-8000-000000000013', 'monthly_costs',    6400),
  ('dddddddd-0000-4000-8000-000000000014', 'employees',          3),
  ('dddddddd-0000-4000-8000-000000000014', 'hours_worked',     180),
  ('dddddddd-0000-4000-8000-000000000014', 'monthly_revenue',  2900),
  ('dddddddd-0000-4000-8000-000000000014', 'monthly_costs',    2400)
) AS v(client_uuid, metric_name, val)
JOIN field_entry e ON e.client_uuid = v.client_uuid::uuid
JOIN metric_type mt ON mt.metric_name = v.metric_name
ON CONFLICT (entry_id, metric_type_id) DO NOTHING;

-- ---------------------------------------------------------------------------------------------
-- Stories: one published, one draft
-- ---------------------------------------------------------------------------------------------
INSERT INTO story (story_title, body, program_id, entry_id, status, published_by_user_id, published_at)
SELECT v.title, v.body, p.program_id, NULL, v.status,
       CASE WHEN v.status = 'published' THEN u.user_id END,
       CASE WHEN v.status = 'published' THEN now() - interval '10 days' END
FROM (VALUES
  ('Bedtime stories, fake edition (demo)',
   'DEMO STORY, invented for testing. A parent in a made-up village describes how the reading circle gave the family a new evening habit. No real person or place is described.',
   'Reading Circles (demo)', 'published'),
  ('The first press day (demo)',
   'DEMO STORY, invented for testing. A draft about the coconut oil co-op''s first pressing day, waiting for an editor to review.',
   'Coconut Oil Co-op (demo)', 'draft')
) AS v(title, body, program_name, status)
JOIN program p ON p.program_name = v.program_name
JOIN staff_user u ON lower(u.email) = 'editor@example.com'
WHERE NOT EXISTS (SELECT 1 FROM story s WHERE s.story_title = v.title);

-- ---------------------------------------------------------------------------------------------
-- Consent for the demo stories (fake people). The public story pages only show a story linked to
-- at least one consent that has not been withdrawn, so the published demo story gets one.
-- ---------------------------------------------------------------------------------------------
INSERT INTO consent (person_first, person_last, consent_method, recorded_by_user_id, consented_at)
SELECT v.first_name, v.last_name, v.method, u.user_id, now() - interval '12 days'
FROM (VALUES
  ('Demo', 'Parent',   'signed paper'),
  ('Demo', 'Producer', 'verbal')
) AS v(first_name, last_name, method)
JOIN staff_user u ON lower(u.email) = 'field@example.com'
WHERE NOT EXISTS (SELECT 1 FROM consent c WHERE c.person_first = v.first_name AND c.person_last = v.last_name);

INSERT INTO story_consent (story_id, consent_id)
SELECT s.story_id, c.consent_id
FROM (VALUES
  ('Bedtime stories, fake edition (demo)', 'Parent'),
  ('The first press day (demo)',           'Producer')
) AS v(title, person_last)
JOIN story s ON s.story_title = v.title
JOIN consent c ON c.person_first = 'Demo' AND c.person_last = v.person_last
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------------------------
-- Public team profiles (fake people; not linked to staff_user)
-- ---------------------------------------------------------------------------------------------
-- The six FICTIONAL About-page profiles; same rows as scripts/sample-profiles.js (keep in sync).
-- A /assets/sample-portrait-N.webp portrait marks a row as a sample on the public page.
INSERT INTO team_member (first_name, last_name, role_title, member_group, bio, photo_path, is_public_contact, sort_order)
SELECT v.first_name, v.last_name, v.role_title, v.member_group, v.bio, v.photo_path, false, v.sort_order
FROM (VALUES
  ('Lani',   'Wale', 'Executive Director',          'leadership', 'Coordinates strategy and partnerships, keeping community priorities at the center of the association’s work.', '/assets/sample-portrait-1.webp', 100),
  ('Peter',  'Nasi', 'Programs Lead',               'leadership', 'Works with local partners to shape education, essential resources, and livelihoods programs.',               '/assets/sample-portrait-2.webp', 101),
  ('Ruth',   'Bisi', 'Community Partnerships Lead', 'leadership', 'Builds relationships with community leaders and supports locally guided planning.',                        '/assets/sample-portrait-3.webp', 102),
  ('Daniel', 'Ramo', 'Board Chair',                 'board',      'Guides governance and helps the association stay accountable to the communities it serves.',                 '/assets/sample-portrait-4.webp', 103),
  ('Anna',   'Talo', 'Treasurer',                   'board',      'Supports financial oversight, planning, and careful stewardship of resources.',                              '/assets/sample-portrait-5.webp', 104),
  ('Simon',  'Kavo', 'Board Member',                'board',      'Brings community and education perspectives to the association’s direction.',                               '/assets/sample-portrait-6.webp', 105)
) AS v(first_name, last_name, role_title, member_group, bio, photo_path, sort_order)
WHERE NOT EXISTS (SELECT 1 FROM team_member t WHERE t.first_name = v.first_name AND t.last_name = v.last_name);

-- ---------------------------------------------------------------------------------------------
-- Partner organizations, contacts and inquiries in different CRM statuses
-- ---------------------------------------------------------------------------------------------
INSERT INTO organization (org_name, org_type_id, is_public_partner)
SELECT v.org_name, ot.org_type_id, v.is_public_partner
FROM (VALUES
  ('Example Pacific University (demo)', 'University', true),
  ('Sample Island Foundation (demo)',   'Foundation', true),
  ('Demo Harbour Traders',              'Business',   false)
) AS v(org_name, type_name, is_public_partner)
JOIN org_type ot ON ot.type_name = v.type_name
ON CONFLICT (lower(org_name)) DO NOTHING;

INSERT INTO contact (email, first_name, last_name, phone, job_title, organization_id, country_id, state_region,
                     contact_type_id, status_id, owner_user_id, newsletter_opt_in, newsletter_opt_in_at)
SELECT v.email, v.first_name, v.last_name, v.phone, v.job_title, o.organization_id, c.country_id, v.state_region,
       ct.contact_type_id, cs.status_id, ou.user_id, v.opt_in, CASE WHEN v.opt_in THEN now() - interval '30 days' END
FROM (VALUES
  ('casey.sample@example.org',  'Casey',  'Sample',  '+1 555 0100', 'Program lead',   'Example Pacific University (demo)', 'United States', 'Utah',        'University', 'In conversation', true),
  ('jordan.demo@example.org',   'Jordan', 'Demo',    '+61 555 0101', 'Trustee',       'Sample Island Foundation (demo)',   'Australia',     'Queensland',  'Funder',     'Partner/Donor',   true),
  ('riley.example@example.com', 'Riley',  'Example', NULL,           'Owner',         'Demo Harbour Traders',              'New Zealand',   'Auckland',    'Business',   'Contacted',       false),
  ('morgan.test@example.com',   'Morgan', 'Test',    '+1 555 0102',  NULL,            NULL,                                'United States', 'Texas',       'Donor',      'New',             false),
  ('sky.placeholder@example.com','Sky',   'Placeholder', NULL,        NULL,            NULL,                                'Canada',        'Ontario',     'Volunteer/mentor', 'New',       true),
  ('alex.nobody@example.com',   'Alex',   'Nobody',  NULL,           NULL,            NULL,                                'United Kingdom', NULL,         'Inquirer',   'Closed',          false)
) AS v(email, first_name, last_name, phone, job_title, org_name, country_name, state_region, type_name, status_name, opt_in)
JOIN contact_type ct ON ct.type_name = v.type_name
JOIN crm_status cs ON cs.status_name = v.status_name
LEFT JOIN organization o ON lower(o.org_name) = lower(v.org_name)
LEFT JOIN country c ON c.country_name = v.country_name
LEFT JOIN staff_user ou ON lower(ou.email) = 'editor@example.com' AND v.status_name <> 'New'
ON CONFLICT (lower(email)) DO NOTHING;

INSERT INTO inquiry (contact_id, submitted_at, inquiry_type_id, giving_range_id, university_program, message,
                     consent_to_contact, source_page, first_response_at)
SELECT c.contact_id, now() - (v.days_ago || ' days')::interval, it.inquiry_type_id, gr.giving_range_id,
       v.university_program, v.message, true, v.source_page,
       CASE WHEN v.replied THEN now() - (v.days_ago || ' days')::interval + interval '1 day' END
FROM (VALUES
  ('casey.sample@example.org',   40, 'University', NULL,            'Demo Development Studies', 'We would like to place student project teams with a program. (Invented demo message.)', '/partner', true),
  ('jordan.demo@example.org',    55, 'Funder',     '$10,000–$49,999', NULL, 'Our foundation is interested in funding the water and jobs work. (Invented demo message.)', '/donate', true),
  ('riley.example@example.com',  20, 'Business',   NULL,            NULL, 'Could our shop stock products from the sewing studio? (Invented demo message.)', '/partner', true),
  ('morgan.test@example.com',     3, 'Donor',      '$100–$999',     NULL, 'How can I give monthly? (Invented demo message.)', '/donate', false),
  ('sky.placeholder@example.com', 8, 'Volunteer/mentor', NULL,      NULL, 'I can mentor small business owners online. (Invented demo message.)', '/get-involved', false),
  ('alex.nobody@example.com',    70, 'Other',      NULL,            NULL, 'Wrong website, sorry. (Invented demo message.)', '/contact', true)
) AS v(email, days_ago, type_name, range_label, university_program, message, source_page, replied)
JOIN contact c ON lower(c.email) = v.email
JOIN inquiry_type it ON it.type_name = v.type_name
LEFT JOIN giving_range gr ON gr.range_label = v.range_label
WHERE NOT EXISTS (SELECT 1 FROM inquiry i WHERE i.contact_id = c.contact_id AND i.message = v.message);

INSERT INTO inquiry_pillar (inquiry_id, pillar_id)
SELECT i.inquiry_id, pl.pillar_id
FROM (VALUES
  ('casey.sample@example.org', 'Education'),
  ('jordan.demo@example.org', 'Basic human needs'),
  ('jordan.demo@example.org', 'Job creation'),
  ('riley.example@example.com', 'Job creation'),
  ('morgan.test@example.com', 'Education')
) AS v(email, pillar_name)
JOIN contact c ON lower(c.email) = v.email
JOIN inquiry i ON i.contact_id = c.contact_id
JOIN pillar pl ON pl.pillar_name = v.pillar_name
ON CONFLICT DO NOTHING;

INSERT INTO inquiry_support_type (inquiry_id, support_type_id)
SELECT i.inquiry_id, st.support_type_id
FROM (VALUES
  ('casey.sample@example.org', 'Student projects'),
  ('jordan.demo@example.org', 'Funding'),
  ('morgan.test@example.com', 'Funding'),
  ('sky.placeholder@example.com', 'Mentoring')
) AS v(email, support_name)
JOIN contact c ON lower(c.email) = v.email
JOIN inquiry i ON i.contact_id = c.contact_id
JOIN support_type st ON st.support_name = v.support_name
ON CONFLICT DO NOTHING;

INSERT INTO contact_note (contact_id, note_num, note_text, author_user_id)
SELECT c.contact_id, 1, v.note_text, u.user_id
FROM (VALUES
  ('casey.sample@example.org', 'Demo note: replied with the partner pack; call planned.'),
  ('jordan.demo@example.org',  'Demo note: pledge agreed in principle (fake).')
) AS v(email, note_text)
JOIN contact c ON lower(c.email) = v.email
JOIN staff_user u ON lower(u.email) = 'editor@example.com'
ON CONFLICT (contact_id, note_num) DO NOTHING;

RESET ROLE;
