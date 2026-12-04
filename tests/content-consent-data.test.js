// Integration tests for the staff content tools (node:test + supertest against a throwaway
// PostgreSQL started by tests/helpers/testdb.js):
//   - A-02/A-06: CMS drafts, publishing (only roles with can_publish), version restore, help page
//   - A-03: withdrawing consent hides the photo from /photos/:id and withdraws linked stories
//   - A-04: the generic Records & lists editor creates, updates, deletes and audits rows
//   - programs auto-fill province coordinates and keep the user's input on validation errors
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const request = require("supertest");
const { generateSync, generateSecret } = require("otplib");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp, extractToken } = require("./helpers/app");
const { createPasswords } = require("../src/services/passwords");
const { createMfa } = require("../src/services/mfa");
const { createLocalStorage } = require("../src/services/photoStorage");

let testDb;
let ctx;
let photoDir;
let editorCreds;
let viewerCreds;
let photoId;
let consentId;
let storyId;

const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x1a, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(40)]);

test.before(async () => {
  testDb = await startTestDatabase();
  photoDir = fs.mkdtempSync(path.join(os.tmpdir(), "srca-a03-"));
  ctx = makeTestApp(testDb.env, { bcryptCost: 4 }, { photoStorage: createLocalStorage({ dir: photoDir }) });
  const passwords = createPasswords({ cost: 4 });
  const mfa = createMfa({ key: ctx.config.mfaKey, db: ctx.db });

  const mkUser = async (email, roleName, first) => {
    const role = await ctx.db("role").where({ role_name: roleName }).first("role_id");
    const secret = generateSecret();
    const [u] = await ctx.db("staff_user").insert({
      email, first_name: first, last_name: "User", role_id: role.role_id,
      password_hash: await passwords.hash("a long passphrase 123"), mfa_enabled: true,
    }).returning("user_id");
    await ctx.db("staff_user").where({ user_id: u.user_id }).update({ mfa_secret: mfa.encrypt(secret, u.user_id) });
    return { userId: u.user_id, email, password: "a long passphrase 123", secret };
  };

  editorCreds = await mkUser("editor-a02@example.test", "editor", "Ed");
  viewerCreds = await mkUser("viewer-a02@example.test", "viewer", "Vic");

  // Seed one approved entry + uploaded photo + consent + story for A-03 tests.
  const [pil] = await ctx.db("pillar").select("pillar_id").limit(1);
  const [prov] = await ctx.db("province").select("province_id").limit(1);
  const [prog] = await ctx.db("program").insert({
    program_name: "Water Well", program_type: "project", pillar_id: pil.pillar_id,
    description: "Clean water", province_id: prov.province_id, location_name: "Gizo",
    latitude: -8.1, longitude: 156.8, program_status: "active",
  }).returning("program_id");
  const et = await ctx.db("entry_type").where({ type_name: "Visit" }).first("entry_type_id");
  const rs = await ctx.db("review_status").where({ status_name: "Approved" }).first("review_status_id");
  const [entry] = await ctx.db("field_entry").insert({
    client_uuid: crypto.randomUUID(), program_id: prog.program_id, entry_type_id: et.entry_type_id,
    entry_date: "2026-12-01", location_source: "program", gps_error: "timeout",
    recorded_by_user_id: editorCreds.userId, review_status_id: rs.review_status_id,
    reviewed_by_user_id: editorCreds.userId, reviewed_at: new Date(),
    device_created_at: new Date(),
  }).returning("entry_id");

  const key = "field/2026/12/test-photo.webp";
  await createLocalStorage({ dir: photoDir }).put({ key, body: WEBP, contentType: "image/webp" });
  const [ph] = await ctx.db("photo").insert({
    file_path: key, entry_id: entry.entry_id, photo_uuid: crypto.randomUUID(),
    bytes: WEBP.length, width_px: 100, height_px: 100, shows_people: true, shows_minor: false,
    upload_status: "uploaded", taken_at: new Date(),
  }).returning("photo_id");
  photoId = ph.photo_id;

  const [con] = await ctx.db("consent").insert({
    person_first: "Lina", person_last: "Soga", consent_method: "verbal",
    recorded_by_user_id: editorCreds.userId,
  }).returning("consent_id");
  consentId = con.consent_id;
  await ctx.db("photo_consent").insert({ photo_id: photoId, consent_id: consentId });

  const [st] = await ctx.db("story").insert({
    story_title: "Clean Water Story", body: "Community story", program_id: prog.program_id,
    status: "published", published_by_user_id: editorCreds.userId, published_at: new Date(),
  }).returning("story_id");
  storyId = st.story_id;
  await ctx.db("story_consent").insert({ story_id: storyId, consent_id: consentId });
});

test.after(async () => {
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
  fs.rmSync(photoDir, { recursive: true, force: true });
});

async function signIn(creds) {
  const agent = request.agent(ctx.app);
  const lp = await agent.get("/login");
  await agent.post("/login").type("form").send({ _csrf: extractToken(lp.text), email: creds.email, password: creds.password });
  const mp = await agent.get("/mfa/verify");
  ctx.clock.t += 31000;
  const code = generateSync({ secret: creds.secret, epoch: ctx.clock.t / 1000 });
  const done = await agent.post("/mfa/verify").type("form").send({ _csrf: extractToken(mp.text), code });
  assert.equal(done.status, 303);
  return agent;
}

test("A-02 / A-06: site content drafts, publish (requirePublish), version restore, and /admin/help", async () => {
  const editor = await signIn(editorCreds);
  const viewer = await signIn(viewerCreds);

  const help = await viewer.get("/admin/help");
  assert.equal(help.status, 200);
  assert.match(help.text, /Database backups &amp; restore policy/);

  const page = await editor.get("/admin/content/about");
  const csrf = extractToken(page.text);

  // Viewer cannot save draft or publish.
  const vPage = await viewer.get("/admin/content/about");
  assert.equal((await viewer.post("/admin/content/about/publish").type("form").send({ _csrf: extractToken(vPage.text), title: "Hack", body: "Hack" })).status, 403);

  // Saving a draft redirects (303) and is NOT shown on public /about.
  const draft = await editor.post("/admin/content/about/draft").type("form").send({ _csrf: csrf, title: "Draft Headline", body: "Draft body text" });
  assert.equal(draft.status, 303);
  assert.doesNotMatch((await request(ctx.app).get("/about")).text, /Draft Headline/);

  // Publish IS shown on /about.
  const pub = await editor.post("/admin/content/about/publish").type("form").send({ _csrf: csrf, title: "Published Headline", body: "Published body text" });
  assert.equal(pub.status, 303);
  assert.match((await request(ctx.app).get("/about")).text, /Published Headline/);

  // Restore v1 into a new draft: redirect, with the message on the page it lands on.
  const ver1 = await ctx.db("content_version").where({ version_num: 1 }).first("version_id");
  const restored = await editor.post(`/admin/content/about/restore/${ver1.version_id}`).type("form").send({ _csrf: csrf });
  assert.equal(restored.status, 303);
  const landed = await editor.get(restored.headers.location);
  assert.match(landed.text, /Version 1 was copied into a new draft/);
});

test("A-03: consent withdrawal immediately hides /photos/:id publicly and withdraws linked story", async () => {
  const editor = await signIn(editorCreds);

  // Before withdrawal: public visitor gets 200 image/webp.
  const before = await request(ctx.app).get(`/photos/${photoId}`);
  assert.equal(before.status, 200);
  assert.equal(before.headers["content-type"], "image/webp");

  const cPage = await editor.get("/admin/consent?q=Soga");
  assert.equal(cPage.status, 200);
  assert.match(cPage.text, /Lina Soga/);

  const withdraw = await editor.post(`/admin/consent/${consentId}/withdraw`).type("form").send({
    _csrf: extractToken(cPage.text), reason: "Person requested removal",
  });
  assert.equal(withdraw.status, 200);

  // After withdrawal: public visitor gets 404, staff still sees 200, story becomes withdrawn.
  const afterPublic = await request(ctx.app).get(`/photos/${photoId}`);
  assert.equal(afterPublic.status, 404);
  const afterStaff = await editor.get(`/photos/${photoId}`);
  assert.equal(afterStaff.status, 200);
  const st = await ctx.db("story").where({ story_id: storyId }).first("status");
  assert.equal(st.status, "withdrawn");
});

test("A-04: generic CRUD creates, updates, enforces requirePublish, and deletes with audit", async () => {
  const editor = await signIn(editorCreds);
  const viewer = await signIn(viewerCreds);

  const tmPage = await editor.get("/admin/data/team_member");
  const csrf = extractToken(tmPage.text);

  // Viewer cannot publish a document.
  const vDoc = await viewer.get("/admin/data/document");
  assert.equal((await viewer.post("/admin/data/document").type("form").send({ _csrf: extractToken(vDoc.text), title: "x" })).status, 403);

  // Create team_member + check /contact.
  const created = await editor.post("/admin/data/team_member").type("form").send({
    _csrf: csrf, first_name: "Tomi", last_name: "Beni", role_title: "Field Lead",
    member_group: "staff", is_public_contact: "1", public_email: "tomi@srca.example", sort_order: "5",
  });
  assert.equal(created.status, 201);
  assert.match((await request(ctx.app).get("/contact")).text, /Tomi Beni/);

  const row = await ctx.db("team_member").where({ public_email: "tomi@srca.example" }).first("member_id");
  const updated = await editor.post(`/admin/data/team_member/${row.member_id}`).type("form").send({
    _csrf: csrf, first_name: "Tomi", last_name: "Beni-Updated", role_title: "Director",
    member_group: "leadership", is_public_contact: "1", public_email: "tomi@srca.example", sort_order: "5",
  });
  assert.equal(updated.status, 200);
  assert.match(updated.text, /Beni-Updated/);

  const del = await editor.post(`/admin/data/team_member/${row.member_id}/delete`).type("form").send({ _csrf: csrf });
  assert.equal(del.status, 200);
  assert.equal(await ctx.db("team_member").where({ member_id: row.member_id }).first(), undefined);
});

test("program auto-fills province coordinates, explains rule errors clearly, and preserves inputs on 422", async () => {
  const editor = await signIn(editorCreds);
  const page = await editor.get("/admin/data/program");
  const csrf = extractToken(page.text);
  const pil = await ctx.db("pillar").first("pillar_id");
  const prov = await ctx.db("province").where({ province_name: "Malaita" }).first("province_id");

  // 1. Project with monthly_cost_target gives a clear rule message AND keeps typed inputs.
  const bad = await editor.post("/admin/data/program").type("form").send({
    _csrf: csrf,
    program_name: "Auki Clinic Build",
    program_type: "project",
    pillar_id: String(pil.pillar_id),
    description: "Keep my description!",
    province_id: String(prov.province_id),
    location_name: "Auki",
    latitude: "",
    longitude: "",
    program_status: "active",
    monthly_cost_target: "500",
  });
  assert.equal(bad.status, 422);
  assert.match(bad.text, /Monthly cost target is only allowed for businesses/);
  assert.match(bad.text, /Auki Clinic Build/);
  assert.match(bad.text, /Keep my description!/);

  // 2. Omitting latitude & longitude auto-fills Malaita coordinates and succeeds (201).
  const ok = await editor.post("/admin/data/program").type("form").send({
    _csrf: csrf,
    program_name: "Auki Clinic Build",
    program_type: "project",
    pillar_id: String(pil.pillar_id),
    description: "Auto coords test",
    province_id: String(prov.province_id),
    location_name: "Auki",
    latitude: "",
    longitude: "",
    program_status: "active",
    monthly_cost_target: "",
  });
  assert.equal(ok.status, 303); // saved as a hidden draft, redirected back to the edit page
  const created = await ctx.db("program").where({ program_name: "Auki Clinic Build" }).first();
  assert.ok(created);
  assert.equal(Number(created.latitude), -8.77);
  assert.equal(Number(created.longitude), 160.7);
  assert.equal(created.is_published, false);
});

test("public financial reports reflect staff records by year and only link published documents", async () => {
  const visitor = request(ctx.app);
  const empty = await visitor.get("/financial-reports").expect(200);
  assert.match(empty.text, /Financial figures and documents will appear here/);
  assert.match(empty.text, /<a href="\/financial-reports" aria-current="page">/);

  const staff = await signIn(editorCreds);
  const csrf = extractToken((await staff.get("/admin/data/spending").expect(200)).text);
  const save = (path, data, status) => staff.post(path).type("form").send({ _csrf: csrf, ...data }).expect(status);
  const spendingPath = "/admin/data/spending";
  const docPath = "/admin/data/document";
  const education = await ctx.db("pillar").where({ slug: "education" }).first("pillar_id");
  const annual = await ctx.db("doc_type").where({ type_name: "Annual report" }).first("doc_type_id");
  const governance = await ctx.db("doc_type").where({ type_name: "Governance" }).first("doc_type_id");

  const expense = { fiscal_year: "2025", category: "School fees", pillar_id: education.pillar_id, amount_usd: "1230.00" };
  await save(spendingPath, expense, 201);
  await save(spendingPath, { ...expense, category: "Classroom supplies", amount_usd: "4.56" }, 201);
  await save(spendingPath, { fiscal_year: "2025", category: "Office operations", amount_usd: "0.44" }, 201);
  await save(spendingPath, { ...expense, fiscal_year: "2024", category: "Prior-year supplies", amount_usd: "25" }, 201);

  const draft = { title: "2025 Annual Report", doc_type_id: annual.doc_type_id, period_year: "2025", file_path: "docs/annual-2025.pdf" };
  await save(docPath, draft, 201);
  await save(docPath, { ...draft, file_path: "javascript:alert(1)", is_published: "1" }, 422);
  await save(docPath, {
    title: "Constitution and bylaws", doc_type_id: governance.doc_type_id, period_year: "2026",
    file_path: "https://example.test/bylaws.pdf", is_published: "1",
  }, 201);

  // The page opens on the last FINISHED year; an unfinished year is "year to date" (clock injected).
  const { getFinancialReport } = require("../src/services/financialReports");
  const inDecember2026 = await getFinancialReport(ctx.db, undefined, new Date("2026-12-03T00:00:00Z"));
  assert.deepEqual([inDecember2026.years, inDecember2026.year, inDecember2026.yearToDate], [[2026, 2025, 2024], 2025, false]);
  const asked2026 = await getFinancialReport(ctx.db, "2026", new Date("2026-12-03T00:00:00Z"));
  assert.deepEqual([asked2026.year, asked2026.yearToDate], [2026, true]);
  const nextYear = await getFinancialReport(ctx.db, undefined, new Date("2027-01-15T00:00:00Z"));
  assert.deepEqual([nextYear.year, nextYear.yearToDate], [2026, false]);
  const thisYear = new Date(ctx.clock.t).getUTCFullYear();
  const opened = await visitor.get("/financial-reports").expect(200);
  assert.match(opened.text, new RegExp(`value="${[2026, 2025, 2024].find((y) => y < thisYear) ?? 2026}" selected`));

  const latest = await visitor.get("/financial-reports?year=2026").expect(200);
  assert.equal(latest.headers["cache-control"], "no-store");
  assert.match(latest.text, /value="2026" selected/);
  assert.match(latest.text, /No annual spending figures are available for 2026/);
  assert.doesNotMatch(latest.text, /<canvas/);
  assert.match(latest.text, /href="https:\/\/example\.test\/bylaws\.pdf">Constitution and bylaws/);
  assert.doesNotMatch(latest.text, /School fees/);

  const beforePublish = await visitor.get("/financial-reports?year=2025").expect(200);
  assert.match(beforePublish.text, /\$1,235</);
  assert.doesNotMatch(beforePublish.text, /\$1,235\.00/);
  assert.match(beforePublish.text, /School fees<small>Education/);
  assert.match(beforePublish.text, /Office operations<small>Administration/);
  assert.match(beforePublish.text, /data-cents="123456">\s*<span class="report-legend__label">Education/);
  assert.match(beforePublish.text, /<meter min="0" max="123500" value="123500"/);
  assert.match(beforePublish.text, /<meter min="0" max="123500" value="2500"/);
  assert.doesNotMatch(beforePublish.text, /2025 Annual Report|Prior-year supplies|Constitution and bylaws/);

  const doc = await ctx.db("document").where({ title: draft.title }).first("document_id");
  const row = await ctx.db("spending").where({ fiscal_year: 2025, category: expense.category }).first("spending_id");
  await save(`${docPath}/${doc.document_id}`, { ...draft, is_published: "1" }, 200);
  await save(`${spendingPath}/${row.spending_id}`, { ...expense, amount_usd: "1995.50" }, 200);

  const updated = await visitor.get("/accountability?year=2025").expect(200);
  assert.match(updated.text, /href="\/docs\/annual-2025\.pdf">2025 Annual Report/);
  assert.match(updated.text, /\$2,000\.50/);
  assert.match(updated.text, /data-cents="200006">\s*<span class="report-legend__label">Education/);
  assert.match(updated.text, /<meter min="0" max="200050" value="200050"/);
  const prior = await visitor.get("/financial-reports?year=2024").expect(200);
  assert.match(prior.text, /Prior-year supplies/);
  assert.match(prior.text, /No public copy posted for 2024/);

  await save(`${docPath}/${doc.document_id}`, draft, 200);
  const unpublished = await visitor.get("/financial-reports?year=2025").expect(200);
  assert.doesNotMatch(unpublished.text, /2025 Annual Report|annual-2025\.pdf/);
});

test("standing disclosures appear year-round and annual filings stay in the correct reporting years", async () => {
  const staff = await signIn(editorCreds);
  const visitor = request(ctx.app);
  const path = "/admin/data/document";
  const crm = await staff.get(path).expect(200);
  const token = extractToken(crm.text);
  const typeEditor = await staff.get("/admin/data/doc_type").expect(200);
  assert.match(typeEditor.text, /Requires a reporting year/);
  await staff.post("/admin/data/doc_type").type("form").send({
    _csrf: token, type_name: "Additional annual record", requires_reporting_year: "1",
  }).expect(201);
  const types = Object.fromEntries((await ctx.db("doc_type").select("type_name", "doc_type_id"))
    .map((row) => [row.type_name, row.doc_type_id]));
  const save = (type, fields, status = 201) => staff.post(path).type("form").send({
    _csrf: token, doc_type_id: types[type], file_path: "https://example.test/public-copy.pdf", is_published: "1", ...fields,
  }).expect(status);

  await save("Tax exemption application", { title: "Approved public application" });
  await save("Tax exemption letter and correspondence", { title: "Determination letter and correspondence" });
  await save("Reviewed financial statements", { title: "Reviewed financials for 2023", period_year: "2023" });
  await save("Form 990", { title: "Filing missing a year" }, 422);
  await save("Additional annual record", { title: "Custom filing missing a year" }, 422);
  await save("Form 990", { title: "Filing with a fractional year", period_year: "2025.5" }, 422);
  await save("Form 990", { title: "2025 original return", period_year: "2025" });
  await save("Form 990", { title: "2025 amended return", period_year: "2025" });
  await save("Form 990-T", { title: "2024 unrelated business return", period_year: "2024" });
  await save("Conflict of interest policy", { title: "Private conflict policy draft", is_published: "0" });

  const report = await visitor.get("/financial-reports?year=2025").expect(200);
  assert.match(report.text, /Reports and filings for 2025/);
  assert.match(report.text, /Registration and governance/);
  for (const heading of ["Annual reports", "Financial statements", "Registrar filings", "Registration", "Trustees and committee", "Trust deed and policies", "Donor reporting"]) {
    assert.ok(report.text.includes(`<h3>${heading}</h3>`), heading);
  }
  // Solomon Islands charitable trust wording, not US nonprofit wording; money first, documents after.
  assert.doesNotMatch(report.text, /Form 990|\bIRS\b|Board of directors|Whistleblower|Executive compensation/);
  assert.ok(report.text.indexOf('id="spending-data"') < report.text.indexOf('id="documents-heading"'));
  assert.ok(report.text.indexOf('id="documents-heading"') < report.text.indexOf('id="disclosures-heading"'));
  assert.match(report.text, /Approved public application/);
  assert.match(report.text, /Determination letter and correspondence/);
  assert.match(report.text, /2025 original return/);
  assert.match(report.text, /2025 amended return/);
  assert.match(report.text, /href="\/inquire\?type=other&amp;from=\/financial-reports"/);
  assert.doesNotMatch(report.text, /Private conflict policy draft|2024 unrelated business return|Reviewed financials for 2023/);

  const prior = await visitor.get("/financial-reports?year=2024").expect(200);
  assert.match(prior.text, /Approved public application/);
  assert.match(prior.text, /2024 unrelated business return/);
  assert.doesNotMatch(prior.text, /2025 original return/);
  const older = await visitor.get("/financial-reports?year=2023").expect(200);
  assert.match(older.text, /Reviewed financials for 2023/);
  assert.match(older.text, /Determination letter and correspondence/);
});

test("staff add, close and validate University Project Board listings in Records & lists", async () => {
  const boardPath = "/admin/data/open_problem";
  const staff = await signIn(editorCreds);
  const csrf = extractToken((await staff.get(boardPath).expect(200)).text);
  const save = (url, data, status) => staff.post(url).type("form").send({ _csrf: csrf, ...data }).expect(status);
  const jobs = await ctx.db("pillar").where({ slug: "jobs" }).first("pillar_id");
  const listing = {
    title: "Market stall bookkeeping study", pillar_id: jobs.pillar_id,
    description: "Help vendors compare simple ways to track sales.", status: "open",
    apply_by: "2099-06-30", funding_amount: "500",
  };

  await save(boardPath, { ...listing, funding_amount: "-1" }, 422);
  await save(boardPath, { ...listing, status: "maybe" }, 422);
  await save(boardPath, listing, 201);
  const row = await ctx.db("open_problem").where({ title: listing.title }).first();
  assert.ok(row.posted_at, "the database fills in posted_at");
  const audited = await ctx.db("audit_log").where({ table_name: "open_problem", record_id: row.problem_id }).first();
  assert.ok(audited, "creating a listing is audited");

  const visitor = request(ctx.app);
  const board = await visitor.get("/project-board").expect(200);
  assert.match(board.text, /Market stall bookkeeping study/);
  assert.match(board.text, /June 30, 2099/);
  assert.match(board.text, /\$500\.00/);
  assert.match(board.text, new RegExp(`/inquire\\?type=university&amp;project=${row.problem_id}&amp;`));

  await save(`${boardPath}/${row.problem_id}`, { ...listing, status: "closed" }, 200);
  assert.doesNotMatch((await visitor.get("/project-board").expect(200)).text, /Market stall bookkeeping study/);

  const viewer = await signIn(viewerCreds);
  const vCsrf = extractToken((await viewer.get(boardPath).expect(200)).text);
  await viewer.post(boardPath).type("form").send({ _csrf: vCsrf, ...listing }).expect(403);
});

// 12-04 walkthrough: a story picks photos from approved field reports; each picked photo brings its
// people's consent with it; the story shows under the chosen pillar (no program needed); deletes ask first.
test("story editor: pick a field report photo, its consent is linked, the story shows under its pillar", async () => {
  const db = ctx.db;
  const pillar = await db("pillar").where({ slug: "basic-needs" }).first("pillar_id");
  const prog = await db("program").first("program_id");
  const et = await db("entry_type").where({ type_name: "Visit" }).first("entry_type_id");
  const rs = await db("review_status").where({ status_name: "Approved" }).first("review_status_id");
  const [entry] = await db("field_entry").insert({
    client_uuid: crypto.randomUUID(), program_id: prog.program_id, entry_type_id: et.entry_type_id,
    entry_date: "2026-12-02", location_source: "program", gps_error: "timeout",
    recorded_by_user_id: editorCreds.userId, review_status_id: rs.review_status_id,
    reviewed_by_user_id: editorCreds.userId, reviewed_at: new Date(), device_created_at: new Date(),
  }).returning("entry_id");
  const key = "field/2026/12/story-pick.webp";
  await createLocalStorage({ dir: photoDir }).put({ key, body: WEBP, contentType: "image/webp" });
  const [ph] = await db("photo").insert({
    file_path: key, entry_id: entry.entry_id, photo_uuid: crypto.randomUUID(), bytes: WEBP.length, width_px: 100, height_px: 100,
    shows_people: true, upload_status: "uploaded", taken_at: new Date(), alt_text: "A new water tank",
  }).returning("photo_id");
  const [con] = await db("consent").insert({ person_first: "Mere", person_last: "Picker", consent_method: "verbal", recorded_by_user_id: editorCreds.userId }).returning("consent_id");
  await db("photo_consent").insert({ photo_id: ph.photo_id, consent_id: con.consent_id });

  const editor = await signIn(editorCreds);
  const form = await editor.get("/admin/data/story");
  assert.match(form.text, /data-story-photos/);
  assert.match(form.text, new RegExp(`value="${ph.photo_id}" data-consents="${con.consent_id}"`));
  assert.match(form.text, /Consent: Mere Picker/);
  assert.match(form.text, /name="pillar_id"/);
  assert.doesNotMatch(form.text, /name="program_id"/);
  const csrf = extractToken(form.text);

  // No consent ticked by hand: picking the photo is enough.
  const body = { _csrf: csrf, story_title: "Tank Day Story", body: "Water close to home.", pillar_id: String(pillar.pillar_id), photo_ids: String(ph.photo_id) };
  assert.equal((await editor.post("/admin/data/story").type("form").send(body)).status, 303);
  const story = await db("story").where({ story_title: "Tank Day Story" }).first();
  assert.equal(story.program_id, null);
  assert.equal((await editor.post(`/admin/data/story/${story.story_id}/publish`).type("form").send(body)).status, 303);
  assert.deepEqual(await db("story_consent").where({ story_id: story.story_id }).pluck("consent_id"), [con.consent_id]);
  assert.deepEqual(await db("story_photo").where({ story_id: story.story_id }).pluck("photo_id"), [ph.photo_id]);

  const pub = (await request(ctx.app).get("/stories/basic-needs")).text;
  assert.match(pub, /Tank Day Story/);
  assert.match(pub, new RegExp(`src="/photos/${ph.photo_id}"`));
  assert.doesNotMatch((await request(ctx.app).get("/stories/education")).text, /Tank Day Story/);

  // A photo that is not publishable (withdrawn) can't be picked.
  await db("photo").where({ photo_id: ph.photo_id }).update({ withdrawn_at: new Date() });
  const bad = await editor.post(`/admin/data/story/${story.story_id}`).type("form").send(body);
  assert.equal(bad.status, 422);
  assert.doesNotMatch((await request(ctx.app).get("/stories/basic-needs")).text, new RegExp(`/photos/${ph.photo_id}`));

  // Delete buttons ask "Are you sure?" first (public/js/confirm.js).
  const list = await editor.get("/admin/data/story");
  assert.match(list.text, /data-confirm="Delete record #\d+ \(Tank Day Story\)\? This cannot be undone\."/);
  assert.match(list.text, /src="\/js\/confirm\.js/);
});
