// F-06 staff side: when a phone sends an edit based on an old version, staff see both versions and
// choose (src/services/conflicts.js, routes in src/routes/reviews.js). Runs on a real PostgreSQL 18.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const request = require("supertest");
const { generateSync } = require("otplib");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp, extractToken } = require("./helpers/app");
const { createPasswords } = require("../src/services/passwords");
const { saveFieldEntry } = require("../src/services/fieldEntries");

const PW = "correct horse battery staple";
const BIG = { loginRateLimit: { max: 1000, windowMs: 1000 }, loginAccountRateLimit: { max: 1000, windowMs: 1000 } };
let testDb, ctx, ids;
let n = 0;
const agents = {};

test.before(async () => {
  testDb = await startTestDatabase();
  ctx = makeTestApp(testDb.env, { bcryptCost: 4, ...BIG });
  const by = (table, col, name, id) => ctx.db(table).where({ [col]: name }).first(id).then((r) => r[id]);
  const pillar = await ctx.db("pillar").orderBy("pillar_id").first("pillar_id");
  const province = await ctx.db("province").first("province_id");
  const program = async (name) => (await ctx.db("program").insert({
    program_name: name, program_type: "project", pillar_id: pillar.pillar_id, description: "Test", province_id: province.province_id,
    location_name: "Test Village", latitude: -9.43, longitude: 160, program_status: "active",
  }).returning("program_id"))[0].program_id;
  ids = {
    garden: await program("Conflict Garden"), tank: await program("Conflict Tank"),
    served: await by("entry_type", "type_name", "People served", "entry_type_id"),
    people: await by("metric_type", "metric_name", "people_served", "metric_type_id"),
  };
  for (const role of ["admin", "editor", "viewer", "field"]) agents[role] = await staffAgent(role);
});
test.after(async () => {
  await ctx?.app.locals.mailer.idle();
  ctx?.app.locals.sessionStore.close();
  await ctx?.db.destroy();
  await testDb?.stop();
});

async function staffAgent(role) {
  const email = `${role}${++n}@example.test`;
  const r = await ctx.db("role").where({ role_name: role }).first();
  const [u] = await ctx.db("staff_user").insert({ email, first_name: "Test", last_name: role, role_id: r.role_id, password_hash: await createPasswords({ cost: 4 }).hash(PW) }).returning("user_id");
  const agent = request.agent(ctx.app);
  const login = await agent.get("/login");
  await agent.post("/login").type("form").send({ _csrf: extractToken(login.text), email, password: PW });
  const page = await agent.get("/mfa/setup");
  const secret = page.text.match(/class="secret">([A-Z2-7 ]+)</)[1].replace(/ /g, "");
  const done = await agent.post("/mfa/setup").type("form").send({ _csrf: extractToken(page.text), code: generateSync({ secret, epoch: ctx.clock.t / 1000 }) });
  assert.equal(done.status, 303);
  const token = extractToken((await agent.get("/account/password")).text);
  return { userId: u.user_id, get: (p) => agent.get(p), post: (p, body = {}) => agent.post(p).type("form").send({ _csrf: token, ...body }), raw: agent };
}

// A validated phone entry, in the shape src/validation/fieldEntry.js produces.
const phoneEntry = (extra = {}) => ({
  client_uuid: crypto.randomUUID(), program_id: ids.garden, entry_type_id: ids.served, entry_date: "2026-11-20",
  location: { location_source: "program", gps_error: "timeout", latitude: null, longitude: null, gps_accuracy_m: null, gps_captured_at: null },
  note: "Phone original", metrics: [{ metric_type_id: ids.people, metric_value: 10 }], photos: [], device_created_at: new Date().toISOString(), ...extra,
});

// Makes an entry, has the office change it to version 2, then has the phone send an edit of version 1.
async function conflicted(phoneChanges = {}) {
  const field = { user_id: agents.field.userId };
  const v = phoneEntry();
  const { entry_id: id } = await saveFieldEntry(ctx.db, field, v);
  await ctx.db("field_entry").where({ entry_id: id }).update({ version_no: 2, note: "Office fixed this" });
  await ctx.db("entry_metric").where({ entry_id: id }).update({ metric_value: 12 });
  const result = await saveFieldEntry(ctx.db, field, { ...v, base_version: 1, note: "Phone edit", metrics: [{ metric_type_id: ids.people, metric_value: 15 }], ...phoneChanges });
  assert.equal(result.conflict, true);
  const copy = await ctx.db("entry_version").where({ entry_id: id, is_conflict: true }).first("version_id");
  return { id, versionId: copy.version_id };
}
const entryRow = (id) => ctx.db("field_entry as e").join("review_status as s", "s.review_status_id", "e.review_status_id").where("e.entry_id", id).first("e.*", "s.status_name");
const metricOf = async (id) => Number((await ctx.db("entry_metric").where({ entry_id: id, metric_type_id: ids.people }).first("metric_value")).metric_value);
const resolveUrl = (c) => `/admin/entries/${c.id}/conflicts/${c.versionId}/resolve`;

test("access: staff can look, only admins can choose, field staff and visitors are kept out", async () => {
  const c = await conflicted();
  for (const p of ["/admin/conflicts", `/admin/entries/${c.id}/conflicts`]) {
    for (const role of ["admin", "editor", "viewer"]) assert.equal((await agents[role].get(p)).status, 200, `${role} ${p}`);
    assert.equal((await agents.field.get(p)).status, 403);
    assert.equal((await request(ctx.app).get(p)).status, 303);
  }
  assert.ok(!(await agents.viewer.get(`/admin/entries/${c.id}/conflicts`)).text.includes('name="choice"'), "viewers get no form");
  for (const role of ["editor", "viewer", "field"]) assert.equal((await agents[role].post(resolveUrl(c), { choice: "phone", version: 2 })).status, 403);
  assert.equal((await agents.admin.raw.post(resolveUrl(c)).type("form").send({ choice: "phone", version: 2 })).status, 403, "no CSRF token");
  assert.equal((await ctx.db("entry_version").where({ version_id: c.versionId }).first()).is_chosen, null);
  for (const bad of ["abc", "0", "999999"]) assert.equal((await agents.admin.get(`/admin/entries/${bad}/conflicts`)).status, 404);
});

test("the queue, the entry and the list point staff to the comparison, which shows both versions", async () => {
  const c = await conflicted();
  assert.match((await agents.editor.get("/admin/review")).text, /sync conflict waiting/);
  assert.ok((await agents.editor.get(`/admin/entries/${c.id}`)).text.includes(`href="/admin/entries/${c.id}/conflicts"`));
  assert.ok((await agents.editor.get("/admin/conflicts")).text.includes(`href="/admin/entries/${c.id}/conflicts"`));
  const page = (await agents.admin.get(`/admin/entries/${c.id}/conflicts`)).text;
  for (const text of ["Office fixed this", "Phone edit", "12 people", "15 people", "Differs", "2 fields differ", 'value="office"', 'value="phone"']) assert.ok(page.includes(text), text);
});

test("keeping the office version changes nothing on the entry, records who decided, and is audited", async () => {
  const c = await conflicted();
  const res = await agents.admin.post(resolveUrl(c), { choice: "office", version: 2 });
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, `/admin/entries/${c.id}/conflicts?saved=kept_office`);
  const e = await entryRow(c.id);
  assert.equal(e.note, "Office fixed this");
  assert.equal(e.version_no, 2);
  assert.equal(await metricOf(c.id), 12);
  const copy = await ctx.db("entry_version").where({ version_id: c.versionId }).first();
  assert.equal(copy.is_chosen, false);
  assert.equal(copy.resolved_by_user_id, agents.admin.userId);
  assert.ok(copy.resolved_at);
  const log = await ctx.db("audit_log").where({ table_name: "entry_version", record_id: c.versionId }).first();
  assert.equal(log.user_id, agents.admin.userId);
  assert.deepEqual(log.details, { event: "conflict_resolved", entry_id: c.id, kept: "office", entry_version: 2 });
  assert.ok(!(await agents.admin.get("/admin/conflicts")).text.includes(`/admin/entries/${c.id}/conflicts"`), "off the list");
  assert.ok(!(await agents.admin.get(`/admin/entries/${c.id}`)).text.includes("Compare versions and choose"));
  const again = await agents.admin.post(resolveUrl(c), { choice: "phone", version: 2 });
  assert.equal(again.status, 409, "cannot be decided twice");
  assert.equal((await entryRow(c.id)).note, "Office fixed this");
});

test("using the phone version saves the office's values first, sends the entry back to review, and is audited", async () => {
  const c = await conflicted({ program_id: ids.tank });
  const editor = await ctx.db("staff_user").where({ user_id: agents.editor.userId }).first("user_id");
  await ctx.db("field_entry").where({ entry_id: c.id }).update({ review_status_id: (await ctx.db("review_status").where({ status_name: "Approved" }).first()).review_status_id, reviewed_by_user_id: editor.user_id, reviewed_at: new Date() });
  const res = await agents.admin.post(resolveUrl(c), { choice: "phone", version: 2 });
  assert.equal(res.headers.location, `/admin/entries/${c.id}/conflicts?saved=used_phone`);
  const e = await entryRow(c.id);
  assert.equal(e.note, "Phone edit");
  assert.equal(e.program_id, ids.tank);
  assert.equal(e.version_no, 3);
  assert.equal(e.status_name, "Pending", "a changed entry must be reviewed again");
  assert.equal(e.reviewed_by_user_id, null);
  assert.equal(await metricOf(c.id), 15);
  const copy = await ctx.db("entry_version").where({ version_id: c.versionId }).first();
  assert.equal(copy.is_chosen, true);
  assert.equal(copy.resolved_by_user_id, agents.admin.userId);
  const saved = await ctx.db("entry_version").where({ entry_id: c.id, is_conflict: false }).first();
  assert.equal(saved.data_snapshot.note, "Office fixed this");
  assert.equal(saved.data_snapshot.program_id, ids.garden);
  assert.equal(Number(saved.data_snapshot.metrics[0].metric_value), 12);
  assert.equal(saved.data_snapshot.review_status, "Approved");
  const logs = await ctx.db("audit_log").whereRaw("details->>'event' = 'conflict_resolved'").whereRaw("(details->>'entry_id')::int = ? or (table_name = 'field_entry' and record_id = ?)", [c.id, c.id]);
  assert.deepEqual(logs.map((l) => l.table_name).sort(), ["entry_version", "field_entry"]);
  assert.match((await agents.admin.get(res.headers.location)).text, /Used the phone&#39;s version|Used the phone's version/);
});

test("a stale page, a missing choice or an unknown copy changes nothing", async () => {
  const c = await conflicted();
  const stale = await agents.admin.post(resolveUrl(c), { choice: "phone", version: 1 });
  assert.equal(stale.status, 409);
  assert.match(stale.text, /changed after you opened/);
  const none = await agents.admin.post(resolveUrl(c), { version: 2 });
  assert.equal(none.status, 422);
  assert.equal((await agents.admin.post(`/admin/entries/${c.id}/conflicts/999999/resolve`, { choice: "office", version: 2 })).status, 404);
  const other = await conflicted();
  assert.equal((await agents.admin.post(`/admin/entries/${c.id}/conflicts/${other.versionId}/resolve`, { choice: "office", version: 2 })).status, 404, "a copy of another entry");
  assert.equal((await ctx.db("entry_version").where({ version_id: c.versionId }).first()).is_chosen, null);
  assert.equal((await entryRow(c.id)).note, "Office fixed this");
});
