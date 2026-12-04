// Tests of db/schema.sql and db/seed.sql on a real PostgreSQL 18: all 54 tables exist, the script
// can run twice, the app role has only the rights it should, and every CHECK constraint rejects a
// bad row (DB-03 acceptance: "all CHECK constraints tested by at least one failing insert").
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Client } = require("pg");
const { startTestDatabase } = require("./helpers/testdb");

const TABLES = `pillar inquiry_type support_type giving_range crm_status contact_type org_type country province role
entry_type review_status metric_type doc_type email_type staff_user organization contact inquiry inquiry_pillar
inquiry_support_type contact_note additional_contact email_log gift program field_entry entry_metric entry_version
photo consent photo_consent story story_consent page content_version team_member document spending open_problem
application application_member rubric_criterion application_score milestone progress_report audit_log ai_triage
triage_override ai_draft donor_update donor_update_source ai_call_log contact_update_link`.split(/\s+/);

let testDb;
let admin; // srac_admin (superuser here): bypasses privileges but NOT constraints
let app; // srac_app, like the live app

test.before(async () => {
  testDb = await startTestDatabase();
  admin = await testDb.adminClient();
  app = new Client({
    host: testDb.env.DB_HOST, port: Number(testDb.env.DB_PORT), database: testDb.env.DB_NAME,
    user: testDb.env.DB_USER, password: testDb.env.DB_PASSWORD,
  });
  await app.connect();
});

test.after(async () => {
  await app?.end();
  await admin?.end();
  await testDb?.stop();
});

// One query helper that returns the first column of the first row.
const val = async (sql, params) => (await admin.query(sql, params)).rows[0]?.v;
const id = (table, col, where, param) => val(`SELECT ${col} AS v FROM ${table} WHERE ${where}`, [param]);
const bad = (sql, params, pattern) => assert.rejects(() => admin.query(sql, params), pattern);

test("the 54 workbook tables plus the session, staff_preference and story_photo tables exist and are owned by srac_owner", async () => {
  assert.equal(TABLES.length, 54);
  const { rows } = await admin.query("SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'public'");
  const names = rows.map((r) => r.tablename).sort();
  assert.deepEqual(names, [...TABLES, "session", "staff_preference", "story_photo"].sort()); // staff_preference: db/migrations/003; story_photo: 004
  for (const r of rows) assert.equal(r.tableowner, "srac_owner", r.tablename);
});

test("every table has a primary key and every foreign key column is indexed", async () => {
  const noPk = await admin.query(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'p')`);
  assert.deepEqual(noPk.rows, []);
  // For each FK, some index must start with the FK's first column.
  const unindexed = await admin.query(`
    SELECT c.conrelid::regclass::text AS tbl, a.attname AS col
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f' AND NOT EXISTS (
      SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indkey[0] = c.conkey[1])`);
  assert.deepEqual(unindexed.rows, []);
});

test("schema.sql and seed.sql can run again without errors or duplicate rows", async () => {
  const before = await val("SELECT (SELECT count(*) FROM pillar) + (SELECT count(*) FROM country) + (SELECT count(*) FROM role) AS v");
  await admin.query(fs.readFileSync(path.join(__dirname, "..", "db", "schema.sql"), "utf8"));
  await admin.query(fs.readFileSync(path.join(__dirname, "..", "db", "seed.sql"), "utf8"));
  const after = await val("SELECT (SELECT count(*) FROM pillar) + (SELECT count(*) FROM country) + (SELECT count(*) FROM role) AS v");
  assert.equal(before, after);
});

test("seed data has the lookup values from the workbook and no people", async () => {
  const names = async (sql) => (await admin.query(sql)).rows.map((r) => r.n);
  assert.deepEqual(await names("SELECT type_name n FROM inquiry_type ORDER BY inquiry_type_id"), ["Donor", "Funder", "University", "Business", "Volunteer/mentor", "Other"]);
  assert.deepEqual(await names("SELECT status_name n FROM crm_status ORDER BY sort_order"), ["New", "Contacted", "In conversation", "Partner/Donor", "Closed"]);
  assert.deepEqual(await names("SELECT status_name n FROM review_status ORDER BY review_status_id"), ["Pending", "Approved", "Needs update"]);
  assert.deepEqual(await names("SELECT role_name n FROM role ORDER BY role_id"), ["admin", "editor", "viewer", "field"]);
  assert.equal(await val("SELECT count(*)::int v FROM province"), 10);
  assert.equal(await val("SELECT count(*)::int v FROM pillar"), 3);
  assert.equal(await val("SELECT count(*)::int v FROM country WHERE iso_code IN ('US', 'SB')"), 2);
  for (const t of ["contact", "staff_user", "inquiry", "organization", "team_member", "field_entry", "program"]) {
    assert.equal(await val(`SELECT count(*)::int v FROM ${t}`), 0, `${t} must be empty`);
  }
});

test("srac_app can read and write data but cannot change the schema or the audit log", async () => {
  await app.query("SELECT count(*) FROM contact");
  await assert.rejects(() => app.query("CREATE TABLE should_fail (x int)"), /permission denied/);
  await assert.rejects(() => app.query("DROP TABLE contact"), /must be owner|permission denied/);
  await assert.rejects(() => app.query("ALTER TABLE contact ADD COLUMN x int"), /must be owner|permission denied/);
  // The app may add audit records but never edit or erase them.
  const user = await val("INSERT INTO staff_user (email, first_name, last_name, role_id, password_hash) VALUES ('a@example.com','A','B',1,'x') RETURNING user_id AS v");
  await app.query("INSERT INTO audit_log (user_id, action, table_name, record_id) VALUES ($1, 'create', 'staff_user', $2)", [user, user]);
  await assert.rejects(() => app.query("UPDATE audit_log SET action = 'delete'"), /permission denied/);
  await assert.rejects(() => app.query("DELETE FROM audit_log"), /permission denied/);
  // Sequences work (identity inserts above succeeded as srac_app), and the session table is usable.
  await app.query("INSERT INTO session (sid, sess, expire) VALUES ('s1', '{}', now() + interval '1 hour')");
});

test("CHECK: inquiry consent, message length and newsletter evidence", async () => {
  const t = await id("inquiry_type", "inquiry_type_id", "type_name = $1", "Donor");
  const ct = await id("contact_type", "contact_type_id", "type_name = $1", "Donor");
  const st = await id("crm_status", "status_id", "status_name = $1", "New");
  await bad("INSERT INTO contact (email, first_name, last_name, contact_type_id, status_id, newsletter_opt_in) VALUES ('n@example.com','N','N',$1,$2,true)", [ct, st], /check constraint/);
  const c = await val("INSERT INTO contact (email, first_name, last_name, contact_type_id, status_id) VALUES ('ok@example.com','O','K',$1,$2) RETURNING contact_id AS v", [ct, st]);
  await bad("INSERT INTO contact (email, first_name, last_name, contact_type_id, status_id) VALUES ('OK@Example.com','O','K',$1,$2)", [ct, st], /unique/);
  await bad("INSERT INTO inquiry (contact_id, inquiry_type_id, message, consent_to_contact, source_page) VALUES ($1,$2,'hi',false,'/')", [c, t], /check constraint/);
  await bad("INSERT INTO inquiry (contact_id, inquiry_type_id, message, consent_to_contact, source_page) VALUES ($1,$2,repeat('x',5001),true,'/')", [c, t], /check constraint/);
  await admin.query("INSERT INTO inquiry (contact_id, inquiry_type_id, message, consent_to_contact, source_page) VALUES ($1,$2,'hi',true,'/')", [c, t]);
});

test("CHECK: program rules (cost target only for businesses, Solomon Islands coordinates)", async () => {
  const pillar = await id("pillar", "pillar_id", "slug = $1", "jobs");
  const prov = await id("province", "province_id", "province_name = $1", "Malaita");
  const ins = (type, cost, lat = -8.7, lon = 160.7) =>
    admin.query("INSERT INTO program (program_name, program_type, pillar_id, description, province_id, location_name, latitude, longitude, monthly_cost_target) VALUES ('P', $1, $2, 'd', $3, 'Auki', $4, $5, $6)", [type, pillar, prov, lat, lon, cost]);
  await bad("INSERT INTO program (program_name, program_type, pillar_id, description, province_id, location_name, latitude, longitude) VALUES ('P','farm',$1,'d',$2,'x',-8,160)", [pillar, prov], /check constraint/);
  await assert.rejects(() => ins("project", 100), /check constraint/);
  await assert.rejects(() => ins("business", 100, 40, 160), /check constraint/); // latitude outside range
  await assert.rejects(() => ins("business", -5), /check constraint/);
  await ins("business", 8000);
  await ins("project", null);
});

async function makeEntry(client, { source, lat, lon, acc, capturedAt, err }) {
  const prog = await val("SELECT program_id v FROM program LIMIT 1");
  const et = await id("entry_type", "entry_type_id", "type_name = $1", "Visit");
  const rs = await id("review_status", "review_status_id", "status_name = $1", "Pending");
  const user = await val("SELECT user_id v FROM staff_user LIMIT 1");
  return client.query(
    `INSERT INTO field_entry (client_uuid, program_id, entry_type_id, entry_date, location_source, gps_error, latitude, longitude, gps_accuracy_m, gps_captured_at,
        recorded_by_user_id, review_status_id, device_created_at)
     VALUES (gen_random_uuid(), $1, $2, current_date, $3, $4, $5, $6, $7, $8, $9, $10, now()) RETURNING entry_id`,
    [prog, et, source, err, lat, lon, acc, capturedAt, user, rs]
  );
}

test("CHECK: field_entry GPS vs program-location rule and accuracy limit", async () => {
  const now = new Date();
  // Valid GPS entry and valid fallback entry
  await makeEntry(admin, { source: "gps", lat: -9.5, lon: 159.6, acc: 12.5, capturedAt: now, err: null });
  await makeEntry(admin, { source: "program", lat: null, lon: null, acc: null, capturedAt: null, err: "timeout" });
  // gps entry missing a coordinate / carrying an error
  await assert.rejects(() => makeEntry(admin, { source: "gps", lat: null, lon: 159.6, acc: 12, capturedAt: now, err: null }), /check constraint/);
  await assert.rejects(() => makeEntry(admin, { source: "gps", lat: -9.5, lon: 159.6, acc: 12, capturedAt: now, err: "timeout" }), /check constraint/);
  // fallback with coordinates, or without a reason
  await assert.rejects(() => makeEntry(admin, { source: "program", lat: -9.5, lon: 159.6, acc: null, capturedAt: null, err: "timeout" }), /check constraint/);
  await assert.rejects(() => makeEntry(admin, { source: "program", lat: null, lon: null, acc: null, capturedAt: null, err: null }), /check constraint/);
  await assert.rejects(() => makeEntry(admin, { source: "program", lat: null, lon: null, acc: null, capturedAt: null, err: "bad_reason" }), /check constraint/);
  // GPS worse than 100 m
  await assert.rejects(() => makeEntry(admin, { source: "gps", lat: -9.5, lon: 159.6, acc: 150, capturedAt: now, err: null }), /check constraint/);
  await bad("INSERT INTO field_entry (client_uuid, program_id, entry_type_id, entry_date, recorded_by_user_id, review_status_id, device_created_at, location_source, gps_error) SELECT (SELECT client_uuid FROM field_entry LIMIT 1), 1, 1, current_date, 1, 1, now(), 'program', 'timeout'", [], /unique|duplicate/);
});

test("CHECK: consent needs a guardian for minors, and withdrawal details only when withdrawn", async () => {
  const user = await val("SELECT user_id v FROM staff_user LIMIT 1");
  const ins = (cols, vals) => admin.query(`INSERT INTO consent (person_first, person_last, consent_method, recorded_by_user_id, ${cols}) VALUES ('P','Q','verbal',$1, ${vals})`, [user]);
  await bad("INSERT INTO consent (person_first, person_last, is_minor, consent_method, recorded_by_user_id) VALUES ('P','Q',true,'verbal',$1)", [user], /check constraint/);
  await bad("INSERT INTO consent (person_first, person_last, is_minor, guardian_first, guardian_last, consent_method, recorded_by_user_id) VALUES ('P','Q',true,'G','  ','verbal',$1)", [user], /check constraint/);
  await bad("INSERT INTO consent (person_first, person_last, consent_method, recorded_by_user_id) VALUES ('P','Q','telepathy',$1)", [user], /check constraint/);
  await bad("INSERT INTO consent (person_first, person_last, consent_method, recorded_by_user_id, withdrawal_reason) VALUES ('P','Q','verbal',$1,'x')", [user], /check constraint/);
  await ins("is_minor, guardian_first, guardian_last", "true, 'G', 'H'");
});

test("CHECK: content_version belongs to exactly one parent; story and page publish rules; ai_draft never sent unapproved", async () => {
  const user = await val("SELECT user_id v FROM staff_user LIMIT 1");
  const page = await val("INSERT INTO page (slug, title, body, updated_by_user_id) VALUES ('home','Home','b',$1) RETURNING page_id v", [user]);
  await bad("INSERT INTO content_version (version_num, status, saved_by_user_id, body_snapshot) VALUES (1,'draft',$1,'{}')", [user], /check constraint/); // no parent
  const prog = await val("SELECT program_id v FROM program LIMIT 1");
  await bad("INSERT INTO content_version (page_id, program_id, version_num, status, saved_by_user_id, body_snapshot) VALUES ($1,$2,1,'draft',$3,'{}')", [page, prog, user], /check constraint/); // two parents
  await admin.query("INSERT INTO content_version (page_id, version_num, status, saved_by_user_id, body_snapshot) VALUES ($1,1,'draft',$2,'{}')", [page, user]);
  await bad("INSERT INTO page (slug, title, body, status, updated_by_user_id) VALUES ('x','X','b','published',$1)", [user], /check constraint/);
  await bad("INSERT INTO story (story_title, body, program_id, status) VALUES ('t','b',$1,'published')", [prog], /check constraint/);
  const inq = await val("SELECT inquiry_id v FROM inquiry LIMIT 1");
  await bad("INSERT INTO ai_draft (inquiry_id, draft_text, sent_at) VALUES ($1,'d',now())", [inq], /check constraint/);
});

test("CHECK: audit_log only accepts known actions and table names; team_member public contact needs an email; misc", async () => {
  await bad("INSERT INTO audit_log (action, table_name) VALUES ('hack','contact')", [], /check constraint/);
  await bad("INSERT INTO audit_log (action, table_name) VALUES ('update','not_a_table')", [], /check constraint/);
  await admin.query("INSERT INTO audit_log (action, table_name, record_id, details) VALUES ('export','contact',NULL,'{\"rows\":3}')");
  await bad("INSERT INTO team_member (first_name,last_name,role_title,member_group,is_public_contact) VALUES ('A','B','C','staff',true)", [], /check constraint/);
  await bad("INSERT INTO team_member (first_name,last_name,role_title,member_group) VALUES ('A','B','C','alien')", [], /check constraint/);
  await bad("INSERT INTO gift (contact_id, gift_date, gift_type, amount, currency) VALUES (1, current_date, 'gift', 0, 'USD')", [], /check constraint/);
  await bad("INSERT INTO giving_range (range_label, min_usd, max_usd) VALUES ('bad', 10, 5)", [], /check constraint/);
  await bad("INSERT INTO email_log (inquiry_id, email_type_id, to_address, delivery_status) VALUES (1, 1, 'a@example.com', 'maybe')", [], /check constraint/);
  await bad("INSERT INTO country (country_name, iso_code) VALUES ('Nowhere', 'zz')", [], /check constraint/);
});

test("photo_publishable follows the consent rules", async () => {
  const user = await val("SELECT user_id v FROM staff_user LIMIT 1");
  const rsId = (n) => id("review_status", "review_status_id", "status_name = $1", n);
  const approved = await val("SELECT entry_id v FROM field_entry LIMIT 1");
  const mkPhoto = async (extra = {}) => {
    const o = { entry: approved, showsPeople: true, showsMinor: false, status: "uploaded", withdrawn: null, ...extra };
    return val(
      `INSERT INTO photo (file_path, entry_id, photo_uuid, bytes, width_px, height_px, shows_people, shows_minor, upload_status, withdrawn_at, taken_at)
       VALUES ('p/' || gen_random_uuid(), $1, gen_random_uuid()::text, 1, 1, 1, $2, $3, $4, $5, now()) RETURNING photo_id AS v`,
      [o.entry, o.showsPeople, o.showsMinor, o.status, o.withdrawn]
    );
  };
  const publishable = (pid) => val("SELECT is_publishable AS v FROM photo_publishable WHERE photo_id = $1", [pid]);
  const consent = async ({ minor = false, withdrawn = false } = {}) =>
    val(
      `INSERT INTO consent (person_first, person_last, is_minor, guardian_first, guardian_last, consent_method, recorded_by_user_id, withdrawn_at, withdrawn_by_user_id, withdrawal_reason)
       VALUES ('P','Q',$1,$2,$2,'verbal',$3,$4,$5,$6) RETURNING consent_id AS v`,
      [minor, minor ? "G" : null, user, withdrawn ? new Date() : null, withdrawn ? user : null, withdrawn ? "asked" : null]
    );
  const link = (pid, cid) => admin.query("INSERT INTO photo_consent (photo_id, consent_id) VALUES ($1,$2)", [pid, cid]);

  const setStatus = (name) => rsId(name).then((sid) => admin.query("UPDATE field_entry SET review_status_id = $1 WHERE entry_id = $2", [sid, approved]));

  // Entry not approved yet -> nothing is publishable, even a photo with no people.
  const noPeople = await mkPhoto({ showsPeople: false });
  assert.equal(await publishable(noPeople), false);
  await setStatus("Approved");
  assert.equal(await publishable(noPeople), true, "approved + no people needs no consent");

  const people = await mkPhoto();
  assert.equal(await publishable(people), false, "people shown but no consent");
  const adult = await consent();
  await link(people, adult);
  assert.equal(await publishable(people), true, "one valid consent");
  await admin.query("UPDATE consent SET withdrawn_at = now(), withdrawn_by_user_id = $2, withdrawal_reason = 'asked' WHERE consent_id = $1", [adult, user]);
  assert.equal(await publishable(people), false, "withdrawing a consent hides the photo");

  const kid = await mkPhoto({ showsMinor: true });
  await link(kid, await consent());
  assert.equal(await publishable(kid), false, "a minor is shown but only an adult consented");
  await link(kid, await consent({ minor: true }));
  assert.equal(await publishable(kid), true, "minor consent with guardian present");

  assert.equal(await publishable(await mkPhoto({ showsPeople: false, status: "queued" })), false, "not uploaded yet");
  assert.equal(await publishable(await mkPhoto({ showsPeople: false, withdrawn: new Date() })), false, "photo withdrawn");
  assert.equal(await publishable(await mkPhoto({ showsPeople: false, entry: null })), false, "no field entry, not approved");
  await setStatus("Needs update");
  assert.equal(await publishable(noPeople), false, "entry sent back for an update");
});
