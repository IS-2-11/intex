"use strict";

// scripts/demo-extras.js: sample financial documents, email history, one sync conflict and AI triage
// on the sample inquiries. Runs as the app role (srac_app) on a real PostgreSQL 18. `remove` must
// delete exactly what was added and leave real rows alone.

const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { generateSync } = require("otplib");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp, extractToken } = require("./helpers/app");
const { createPasswords } = require("../src/services/passwords");
const crm = require("../scripts/crm-sample");
const field = require("../scripts/field-sample");
const extras = require("../scripts/demo-extras");

const PW = "correct horse battery staple";
let testDb, ctx, admin, realReplyBefore;

test.before(async () => {
  testDb = await startTestDatabase();
  ctx = makeTestApp(testDb.env, { bcryptCost: 4, loginRateLimit: { max: 1000, windowMs: 1000 }, loginAccountRateLimit: { max: 1000, windowMs: 1000 } });
  const role = await ctx.db("role").where({ role_name: "admin" }).first("role_id");
  await ctx.db("staff_user").insert({ email: "extras-admin@example.test", first_name: "Ada", last_name: "Admin", role_id: role.role_id, password_hash: await createPasswords({ cost: 4 }).hash(PW) });
  admin = request.agent(ctx.app);
  const login = await admin.get("/login");
  await admin.post("/login").type("form").send({ _csrf: extractToken(login.text), email: "extras-admin@example.test", password: PW });
  const page = await admin.get("/mfa/setup");
  const secret = page.text.match(/class="secret">([A-Z2-7 ]+)</)[1].replace(/ /g, "");
  const done = await admin.post("/mfa/setup").type("form").send({ _csrf: extractToken(page.text), code: generateSync({ secret, epoch: ctx.clock.t / 1000 }) });
  assert.equal(done.status, 303);
  await crm.load(ctx.db);
  await field.load(ctx.db);
  realReplyBefore = Number((await ctx.db("email_log").count({ n: "*" }).first()).n);
});

test.after(async () => {
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
});

test("every sample document is its own PDF, marked SAMPLE, and the page accepts its path", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { publicDocumentUrl } = require("../src/services/financialReports");
  const { build, SAMPLE_DOCS } = require("../scripts/make-sample-docs");
  assert.equal(new Set(extras.DOCUMENTS.map((d) => d[3])).size, extras.DOCUMENTS.length, "one file per document");
  for (const [, title, , filePath] of extras.DOCUMENTS) {
    assert.equal(publicDocumentUrl(filePath), filePath);
    const bytes = fs.readFileSync(path.join(__dirname, "..", "public", filePath), "latin1");
    assert.equal(bytes.slice(0, 5), "%PDF-", title);
    assert.match(bytes, /SAMPLE DOCUMENT - INVENTED FOR DEMONSTRATION ONLY/, title);
  }
  // The committed PDFs are what scripts/make-sample-docs.js writes today.
  for (const doc of SAMPLE_DOCS) {
    assert.ok(build(doc).equals(fs.readFileSync(path.join(__dirname, "..", "public", "assets", "sample-docs", doc.file))), `${doc.file} is stale: run node scripts/make-sample-docs.js`);
  }
  // Solomon Islands charitable trust: no US filings; 2026 is unfinished, so no 2026 annual report or statements.
  assert.ok(extras.DOCUMENTS.every(([, title]) => !/form 990|\bIRS\b|whistleblower|board of directors|executive compensation/i.test(title)));
  const for2026 = extras.DOCUMENTS.filter(([, , year]) => year === 2026).map(([type]) => type).sort();
  assert.deepEqual(for2026, ["Annual regulatory filing", "Financial"]);
});

test("load adds documents, email history and one conflict; the pages show them; remove undoes it", async () => {
  const db = ctx.db;
  const result = await extras.load(db);
  assert.equal(result.documents, extras.DOCUMENTS.length);
  assert.equal(result.conflicts, 1);
  assert.ok(result.emailReplies >= 6 && result.emailReplies <= 8, `replies ${result.emailReplies}`);
  assert.deepEqual(result.warnings, []);
  await assert.rejects(extras.load(db), /already loaded/);
  assert.deepEqual(await extras.countSample(db), { documents: extras.DOCUMENTS.length, emailReplies: result.emailReplies, conflicts: 1, triageRows: 0 });

  // Public page: every section lists a sample document, and the link is a PDF under /assets/.
  const page = await request(ctx.app).get("/financial-reports");
  assert.equal(page.status, 200);
  // Opens on 2025 (the last finished year), with the sample notice first.
  assert.match(page.text, /Sample data for demonstration/);
  for (const text of ["Annual report 2025 (sample)", "Statement of receipts and payments 2025 (sample)", "Certificate of incorporation: placeholder (sample)",
    "Trustees and committee members (sample)", "Trust deed and rules (sample)", "Raising concerns policy (sample)", "Use of funds report 2025 (sample)"]) {
    assert.ok(page.text.includes(text), text);
  }
  const ytd = await request(ctx.app).get("/financial-reports?year=2026");
  for (const text of ["Financial report January to October 2026 (sample)", "Annual return to the Registrar 2026 (sample)"]) assert.ok(ytd.text.includes(text), text);
  assert.doesNotMatch(page.text, /Other public records/);
  for (const [, , , filePath] of extras.DOCUMENTS) {
    assert.ok(page.text.includes(filePath) || ytd.text.includes(filePath), filePath);
    const pdf = await request(ctx.app).get(filePath);
    assert.equal(pdf.status, 200);
    assert.match(pdf.headers["content-type"], /application\/pdf/);
  }

  // Email history on a sample inquiry page: a sent staff reply, signed by an existing staff user, no new staff.
  const reply = await db("email_log as e").join("email_type as t", "t.email_type_id", "e.email_type_id").where("t.type_name", "Staff reply").first("e.inquiry_id", "e.to_address", "e.delivery_status");
  assert.ok(reply.to_address.endsWith(extras.CRM_MARK));
  assert.equal(reply.delivery_status, "sent");
  const inq = await admin.get(`/admin/inquiries/${reply.inquiry_id}`);
  assert.equal(inq.status, 200);
  assert.match(inq.text, /Staff reply/);
  assert.equal(Number((await db("staff_user").count({ n: "*" }).first()).n), 1);

  // Conflict list and compare screen.
  const list = await admin.get("/admin/conflicts");
  assert.equal(list.status, 200);
  const entryId = (await db("entry_version").where({ is_conflict: true }).first("entry_id")).entry_id;
  assert.match(list.text, new RegExp(`/admin/entries/${entryId}/conflicts`));
  const compare = await admin.get(`/admin/entries/${entryId}/conflicts`);
  assert.equal(compare.status, 200);
  assert.match(compare.text, /Sample phone edit/);

  const removed = await extras.remove(db);
  assert.deepEqual(removed, { documents: extras.DOCUMENTS.length, emailReplies: result.emailReplies, conflicts: 1, triageRows: 0 });
  assert.deepEqual(await extras.countSample(db), { documents: 0, emailReplies: 0, conflicts: 0, triageRows: 0 });
  assert.equal(Number((await db("email_log").count({ n: "*" }).first()).n), realReplyBefore);
  assert.equal((await db("field_entry").where({ version_no: 2 }).count({ n: "*" }).first()).n, "0", "office version put back");
  assert.doesNotMatch((await request(ctx.app).get("/financial-reports")).text, /sample-docs\/|Sample data for demonstration/);
  assert.doesNotMatch((await admin.get("/admin/conflicts")).text, new RegExp(`/admin/entries/${entryId}/conflicts`));
});

test("triage fills sample inquiries once (keyword rules when AI is off) and remove deletes only those rows", async () => {
  const db = ctx.db;
  const sampleCount = Number((await db("inquiry as i").join("contact as c", "c.contact_id", "i.contact_id").whereRaw("lower(c.email) LIKE '%+sample@example.com'").count({ n: "*" }).first()).n);
  // A real (non-sample) inquiry's triage must survive.
  const real = await db("contact").insert({ email: "real-person@example.test", first_name: "Real", last_name: "Person", contact_type_id: (await db("contact_type").first("contact_type_id")).contact_type_id, status_id: (await db("crm_status").first("status_id")).status_id }).returning("contact_id");
  const [realInq] = await db("inquiry").insert({ contact_id: real[0].contact_id, inquiry_type_id: (await db("inquiry_type").first("inquiry_type_id")).inquiry_type_id, message: "Hello", consent_to_contact: true, source_page: "/contact" }).returning("inquiry_id");
  await db("ai_triage").insert({ inquiry_id: realInq.inquiry_id, triage_status: "triaged", model_name: "keyword-rules", triaged_at: new Date() });

  const first = await extras.triageSamples(db, ctx.config);
  assert.equal(first.triaged, sampleCount);
  assert.deepEqual(first.bySource, { "keyword-rules": sampleCount });
  assert.equal((await extras.triageSamples(db, ctx.config)).triaged, 0, "only inquiries without a triage row");
  assert.equal((await extras.countSample(db)).triageRows, sampleCount);

  const t = await db("ai_triage").where({ inquiry_id: (await db("inquiry as i").join("contact as c", "c.contact_id", "i.contact_id").whereRaw("lower(c.email) LIKE '%+sample@example.com'").first("i.inquiry_id")).inquiry_id }).first("triage_id");
  const staff = await db("staff_user").first("user_id");
  await db("triage_override").insert({ triage_id: t.triage_id, field_name: "pillar", ai_value: "None", staff_value: "Jobs", overridden_by_user_id: staff.user_id });

  const removed = await extras.remove(db);
  assert.equal(removed.triageRows, sampleCount);
  assert.equal((await extras.countSample(db)).triageRows, 0);
  assert.equal(Number((await db("triage_override").count({ n: "*" }).first()).n), 0);
  assert.equal(Number((await db("ai_triage").where({ inquiry_id: realInq.inquiry_id }).count({ n: "*" }).first()).n), 1);
});
