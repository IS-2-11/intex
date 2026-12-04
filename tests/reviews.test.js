// A-01: review queue, entries list, private photos and admin corrections, on a real PostgreSQL 18.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const request = require("supertest");
const { generateSync } = require("otplib");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp, extractToken } = require("./helpers/app");
const { createPasswords } = require("../src/services/passwords");
const { createLocalStorage } = require("../src/services/photoStorage");

const PW = "correct horse battery staple";
const BIG = { loginRateLimit: { max: 1000, windowMs: 1000 }, loginAccountRateLimit: { max: 1000, windowMs: 1000 } };
let testDb, ctx, ids, photoDir, storage;
let n = 0;
const agents = {};

test.before(async () => {
  testDb = await startTestDatabase();
  photoDir = fs.mkdtempSync(path.join(os.tmpdir(), "srca-review-"));
  storage = createLocalStorage({ dir: photoDir });
  ctx = makeTestApp(testDb.env, { bcryptCost: 4, ...BIG }, { photoStorage: storage });
  const by = (table, col, name, id) => ctx.db(table).where({ [col]: name }).first(id).then((r) => r[id]);
  const pillars = await ctx.db("pillar").orderBy("pillar_id").pluck("pillar_id");
  const province = await ctx.db("province").first("province_id");
  const program = async (name, pillar) => (await ctx.db("program").insert({
    program_name: name, program_type: "project", pillar_id: pillar, description: "Test", province_id: province.province_id,
    location_name: "Test Village", latitude: -9.43, longitude: 160, program_status: "active",
  }).returning("program_id"))[0].program_id;
  ids = {
    pillars, garden: await program("Test Garden", pillars[0]), tank: await program("Test Tank", pillars[1]),
    visit: await by("entry_type", "type_name", "Visit", "entry_type_id"), served: await by("entry_type", "type_name", "People served", "entry_type_id"),
    people: await by("metric_type", "metric_name", "people_served", "metric_type_id"),
    Pending: await by("review_status", "status_name", "Pending", "review_status_id"),
    Approved: await by("review_status", "status_name", "Approved", "review_status_id"),
  };
  for (const role of ["admin", "editor", "viewer", "field"]) agents[role] = await staffAgent(role);
});
test.after(async () => {
  await ctx?.app.locals.mailer.idle();
  ctx?.app.locals.sessionStore.close();
  await ctx?.db.destroy();
  await testDb?.stop();
  fs.rmSync(photoDir, { recursive: true, force: true });
});

async function staffAgent(role) {
  const email = `${role}${++n}@example.test`;
  const r = await ctx.db("role").where({ role_name: role }).first();
  const [u] = await ctx.db("staff_user").insert({ email, first_name: "Test", last_name: role, role_id: r.role_id, password_hash: await createPasswords({ cost: 4 }).hash(PW) }).returning("user_id");
  const agent = request.agent(ctx.app);
  const login = await agent.get("/login"); // first, so the POST is built with its CSRF cookie
  await agent.post("/login").type("form").send({ _csrf: extractToken(login.text), email, password: PW });
  const page = await agent.get("/mfa/setup");
  const secret = page.text.match(/class="secret">([A-Z2-7 ]+)</)[1].replace(/ /g, "");
  const done = await agent.post("/mfa/setup").type("form").send({ _csrf: extractToken(page.text), code: generateSync({ secret, epoch: ctx.clock.t / 1000 }) });
  assert.equal(done.status, 303);
  const token = extractToken((await agent.get("/account/password")).text);
  return { userId: u.user_id, get: (p) => agent.get(p), post: (p, body = {}) => agent.post(p).type("form").send({ _csrf: token, ...body }), raw: agent };
}
async function entry(extra = {}, people) {
  const [e] = await ctx.db("field_entry").insert({
    client_uuid: crypto.randomUUID(), program_id: ids.garden, entry_type_id: people === undefined ? ids.visit : ids.served, entry_date: "2026-11-20",
    location_source: "program", gps_error: "timeout", note: "Field note", recorded_by_user_id: agents.field.userId, review_status_id: ids.Pending,
    device_created_at: new Date(), ...extra,
  }).returning("entry_id");
  if (people !== undefined) await ctx.db("entry_metric").insert({ entry_id: e.entry_id, metric_type_id: ids.people, metric_value: people });
  return e.entry_id;
}
async function photo(entryId, extra = {}) {
  const uuid = crypto.randomUUID();
  const [p] = await ctx.db("photo").insert({ file_path: `field/2026/12/${uuid}.webp`, entry_id: entryId, photo_uuid: uuid, bytes: 4, width_px: 10, height_px: 10, shows_people: false, upload_status: "uploaded", taken_at: new Date(), ...extra }).returning(["photo_id", "file_path"]);
  return p;
}
const row = (id) => ctx.db("field_entry as e").join("review_status as s", "s.review_status_id", "e.review_status_id").where("e.entry_id", id).first("e.*", "s.status_name");
const audits = (id) => ctx.db("audit_log").where({ table_name: "field_entry", record_id: id });

test("access: staff read, viewers cannot change anything, field staff and visitors are kept out", async () => {
  const id = await entry();
  for (const p of ["/admin/review", "/admin/entries", `/admin/entries/${id}`]) {
    for (const role of ["admin", "editor", "viewer"]) assert.equal((await agents[role].get(p)).status, 200, `${role} ${p}`);
    assert.equal((await agents.field.get(p)).status, 403);
    assert.equal((await request(ctx.app).get(p)).status, 303);
  }
  const page = (await agents.viewer.get(`/admin/entries/${id}`)).text;
  assert.ok(!/Request changes/.test(page));
  assert.ok(!page.includes(`href="/admin/entries/${id}/edit"`), "viewers get no edit link");
  assert.ok((await agents.admin.get(`/admin/entries/${id}`)).text.includes(`href="/admin/entries/${id}/edit"`), "admins get the edit link");
  for (const a of ["approve", "request-changes"]) assert.equal((await agents.viewer.post(`/admin/review/${id}/${a}`, { version: 1, note: "x" })).status, 403);
  for (const role of ["viewer", "editor"]) {
    assert.equal((await agents[role].get(`/admin/entries/${id}/edit`)).status, 403);
    assert.equal((await agents[role].post(`/admin/entries/${id}/edit`)).status, 403);
  }
  assert.equal((await agents.editor.raw.post(`/admin/review/${id}/approve`).type("form").send({ version: 1 })).status, 403, "no CSRF token");
  assert.equal((await row(id)).status_name, "Pending");
  for (const bad of ["abc", "0", "999999"]) assert.equal((await agents.admin.get(`/admin/entries/${bad}`)).status, 404);
});

test("the queue shows the oldest pending entry first and moves entries between tabs", async () => {
  const newer = await entry({ synced_at: "2026-11-02T00:00:00Z" });
  const older = await entry({ synced_at: "2026-11-01T00:00:00Z" });
  const pending = (await agents.editor.get("/admin/review")).text;
  assert.ok(pending.indexOf(`/admin/entries/${older}"`) < pending.indexOf(`/admin/entries/${newer}"`));
  const res = await agents.editor.post(`/admin/review/${older}/approve`, { version: 1 });
  assert.equal(res.headers.location, "/admin/review?saved=approved");
  assert.ok(!(await agents.editor.get("/admin/review")).text.includes(`/admin/entries/${older}"`));
  assert.ok((await agents.editor.get("/admin/review?tab=approved")).text.includes(`/admin/entries/${older}"`));
});

test("approving records who and when, is audited, and cannot be repeated", async () => {
  const id = await entry();
  await agents.editor.post(`/admin/review/${id}/approve`, { version: 1 });
  const e = await row(id);
  assert.equal(e.status_name, "Approved");
  assert.equal(e.reviewed_by_user_id, agents.editor.userId);
  assert.ok(e.reviewed_at);
  const [log] = await audits(id);
  assert.deepEqual([log.user_id, log.details], [agents.editor.userId, { event: "entry_reviewed", from: "Pending", to: "Approved" }]);
  assert.equal((await agents.admin.post(`/admin/review/${id}/request-changes`, { version: 1, note: "late" })).status, 409);
  assert.equal((await row(id)).status_name, "Approved");
  assert.equal((await audits(id)).length, 1);
});

test("requesting changes needs a note, which the field worker can read; notes are escaped and never audited", async () => {
  const id = await entry();
  assert.equal((await agents.editor.post(`/admin/review/${id}/request-changes`, { version: 1, note: "  " })).status, 422);
  assert.equal((await agents.editor.post(`/admin/review/${id}/request-changes`, { version: 1, note: "x".repeat(2001) })).status, 422);
  assert.equal((await row(id)).status_name, "Pending");
  assert.equal((await agents.editor.post(`/admin/review/${id}/request-changes`, { version: 1, note: "<b>Check the count</b>" })).status, 303);
  assert.equal((await row(id)).status_name, "Needs update");
  assert.match((await agents.viewer.get(`/admin/entries/${id}`)).text, /&lt;b&gt;Check the count/);
  assert.ok(!JSON.stringify(await audits(id)).includes("Check the count"));
  const mine = await agents.field.raw.get("/field/api/my-entries");
  assert.equal(mine.status, 200);
  assert.match(JSON.stringify(mine.body), /Check the count/);
});

test("a decision on an out-of-date version, or before every photo has arrived, is refused", async () => {
  const id = await entry({ version_no: 2 });
  assert.equal((await agents.editor.post(`/admin/review/${id}/approve`, { version: 1 })).status, 409);
  const p = await photo(id, { upload_status: "queued" });
  assert.equal((await agents.editor.post(`/admin/review/${id}/approve`, { version: 2 })).status, 409);
  assert.equal((await row(id)).status_name, "Pending");
  await ctx.db("photo").where({ photo_id: p.photo_id }).update({ upload_status: "uploaded" });
  assert.equal((await agents.editor.post(`/admin/review/${id}/approve`, { version: 2 })).status, 303);
});

test("two reviewers at once: exactly one decision is saved", async () => {
  const id = await entry();
  const res = await Promise.all([agents.editor.post(`/admin/review/${id}/approve`, { version: 1 }), agents.admin.post(`/admin/review/${id}/request-changes`, { version: 1, note: "Wait" })]);
  assert.deepEqual(res.map((r) => r.status).sort(), [303, 409]);
  assert.equal((await audits(id)).length, 1);
});

test("photos: staff only, never cached, 404 when withdrawn, missing or on another entry; missing consent is flagged", async () => {
  const id = await entry();
  const p = await photo(id, { shows_people: true });
  const url = `/admin/entries/${id}/photos/${p.photo_id}`;
  assert.equal((await agents.viewer.get(url)).status, 404, "file not in storage");
  await storage.put({ key: p.file_path, body: Buffer.from("webp") });
  const res = await agents.viewer.get(url);
  assert.deepEqual([res.status, res.headers["content-type"], res.headers["cache-control"]], [200, "image/webp", "private, no-store"]);
  assert.equal((await agents.field.get(url)).status, 403);
  assert.equal((await request(ctx.app).get(url)).status, 303);
  assert.equal((await agents.viewer.get(`/admin/entries/${await entry()}/photos/${p.photo_id}`)).status, 404);
  assert.match((await agents.viewer.get(`/admin/entries/${id}`)).text, /Consent is missing or withdrawn/);
  await ctx.db("photo").where({ photo_id: p.photo_id }).update({ withdrawn_at: new Date() });
  assert.equal((await agents.viewer.get(url)).status, 404);
  await assert.rejects(storage.get({ key: "../outside" }), /Bad storage key/);
});

test("entries list filters by status, pillar, project and date, and ignores bad filters", async () => {
  const a = await entry({ program_id: ids.tank, entry_date: "2026-01-10", review_status_id: ids.Approved });
  const has = async (q, id) => (await agents.viewer.get(`/admin/entries?${q}`)).text.includes(`/admin/entries/${id}"`);
  for (const q of ["status=approved", `pillar=${ids.pillars[1]}`, `program=${ids.tank}`, "from=2026-01-01&to=2026-01-31"]) assert.ok(await has(q, a), q);
  for (const q of ["status=pending", `pillar=${ids.pillars[0]}`, `program=${ids.garden}`, "from=2026-02-01"]) assert.ok(!await has(q, a), q);
  assert.equal((await agents.viewer.get("/admin/entries?status=__proto__&pillar=x&from=nope&page=-1&to[]=1")).status, 200);
  assert.equal((await agents.viewer.get("/admin/review?tab=constructor")).status, 200);
});

test("an admin correction keeps the old version, returns the entry to Pending, and is validated and audited", async () => {
  const id = await entry({}, 46);
  await agents.editor.post(`/admin/review/${id}/approve`, { version: 1 });
  const form = { version: 1, program_id: ids.tank, entry_date: "2026-11-21", note: "Corrected", [`metric_${ids.people}`]: "40" };
  assert.match((await agents.admin.get(`/admin/entries/${id}/edit`)).text, /value="46"/);
  for (const bad of [{ program_id: "999999" }, { entry_date: "2099-01-01" }, { entry_date: "2026-02-31" }, { [`metric_${ids.people}`]: "-1" }, { [`metric_${ids.people}`]: "" }]) {
    assert.equal((await agents.admin.post(`/admin/entries/${id}/edit`, { ...form, ...bad })).status, 422, JSON.stringify(bad));
  }
  assert.equal((await row(id)).status_name, "Approved", "a refused edit changes nothing");
  assert.equal((await agents.admin.post(`/admin/entries/${id}/edit`, form)).status, 303);
  const e = await row(id);
  assert.deepEqual([e.status_name, e.version_no, e.program_id, e.note, e.reviewed_by_user_id], ["Pending", 2, ids.tank, "Corrected", null]);
  assert.equal(Number((await ctx.db("entry_metric").where({ entry_id: id }).first()).metric_value), 40);
  const [v] = await ctx.db("entry_version").where({ entry_id: id });
  assert.deepEqual([v.version_num, v.is_conflict, v.data_snapshot.review_status, Number(v.data_snapshot.metrics[0].metric_value)], [1, false, "Approved", 46]);
  assert.equal((await audits(id)).length, 2);
  assert.equal((await agents.admin.post(`/admin/entries/${id}/edit`, form)).status, 409, "stale edit");
});

test("staff pages link to the review queue", async () => {
  assert.match((await agents.viewer.get("/admin")).text, /href="\/admin\/review"/);
});

test("admins can delete a report in any review tab and a phone retry cannot recreate it", async () => {
  for (const status of ["Pending", "Approved", "Needs update"]) {
    const state = await ctx.db("review_status").where({ status_name: status }).first();
    const uuid = crypto.randomUUID();
    const id = await entry({ client_uuid: uuid, review_status_id: state.review_status_id }, 5);
    const p = await photo(id);
    const url = `/admin/entries/${id}/delete`;
    const form = { version: 1, status };
    assert.match((await agents.admin.get(`/admin/entries/${id}`)).text, /Permanently delete report/);
    assert.equal((await agents.editor.post(url, form)).status, 403);
    assert.equal((await agents.admin.raw.post(url).type("form").send(form)).status, 403);
    assert.equal((await agents.admin.post(url, { ...form, version: 2 })).status, 409);
    assert.equal((await agents.admin.post(url, form)).status, 303);
    assert.equal((await agents.admin.get(`/admin/entries/${id}`)).status, 404);
    assert.equal(await ctx.db("entry_metric").where({ entry_id: id }).first(), undefined);
    const detached = await ctx.db("photo").where({ photo_id: p.photo_id }).first();
    assert.equal(detached.entry_id, null);
    assert.ok(detached.withdrawn_at);
    const { saveFieldEntry } = require("../src/services/fieldEntries");
    await assert.rejects(saveFieldEntry(ctx.db, { user_id: agents.field.userId }, { client_uuid: uuid }),
      { code: "entry_deleted", status: 410 });
  }
});
