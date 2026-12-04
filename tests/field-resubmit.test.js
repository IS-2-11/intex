// Field workers fixing an entry the office marked "Needs update", from the phone:
// GET /field/api/my-entries carries what the fix form needs, and
// POST /field/api/entries/:client_uuid/resubmit saves the fix as a new version back in "Pending".
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const request = require("supertest");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp } = require("./helpers/app");
const { createLocalStorage } = require("../src/services/photoStorage");

let testDb;
let ctx;
let photoDir;
let current;
let alice;
let bob;
let ids;

const fakeGuard = (req, res, next) => {
  if (!current) return res.status(401).json({ error: "unauthenticated" });
  req.user = current;
  next();
};

const HDR = { "X-Requested-With": "srca-field" };
const uuid = () => crypto.randomUUID();
const today = () => new Date().toISOString().slice(0, 10);
const count = async (table, where = {}) => Number((await ctx.db(table).where(where).count({ n: "*" }).first()).n);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x1a, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(40)]);

async function makeUser(email, roleName) {
  const role = await ctx.db("role").where({ role_name: roleName }).first("role_id", "can_publish");
  const [u] = await ctx.db("staff_user").insert({ email, first_name: "Test", last_name: roleName, role_id: role.role_id, password_hash: "not-a-real-hash" }).returning("user_id");
  return { user_id: u.user_id, email, first_name: "Test", last_name: roleName, role_name: roleName, can_publish: role.can_publish };
}

test.before(async () => {
  testDb = await startTestDatabase();
  photoDir = fs.mkdtempSync(path.join(os.tmpdir(), "srca-photos-"));
  ctx = makeTestApp(testDb.env, {}, { fieldGuards: { guardPage: fakeGuard, guardApi: fakeGuard }, photoStorage: createLocalStorage({ dir: photoDir }) });
  alice = await makeUser("alice-fix@example.com", "field");
  bob = await makeUser("bob-fix@example.com", "field");
  const [pillar] = await ctx.db("pillar").select("pillar_id").limit(1);
  const [province] = await ctx.db("province").select("province_id").limit(1);
  const program = (name) => ctx.db("program").insert({
    program_name: name, program_type: "project", pillar_id: pillar.pillar_id, description: "A test project",
    province_id: province.province_id, location_name: "Test Village", latitude: -9.43, longitude: 160.0, program_status: "active",
  }).returning("program_id").then(([r]) => r.program_id);
  const by = (table, col, name, idCol) => ctx.db(table).where({ [col]: name }).first(idCol).then((r) => r[idCol]);
  ids = {
    program: await program("Fix Garden"),
    otherProgram: await program("Fix Clinic"),
    served: await by("entry_type", "type_name", "People served", "entry_type_id"),
    peopleServed: await by("metric_type", "metric_name", "people_served", "metric_type_id"),
    employees: await by("metric_type", "metric_name", "employees", "metric_type_id"),
    pending: await by("review_status", "status_name", "Pending", "review_status_id"),
    needsUpdate: await by("review_status", "status_name", "Needs update", "review_status_id"),
  };
});

test.beforeEach(() => { current = alice; });

test.after(async () => {
  await ctx?.db.destroy();
  await testDb?.stop();
  fs.rmSync(photoDir, { recursive: true, force: true });
});

const photoBody = (extra = {}) => ({
  photo_uuid: uuid(), mime: "image/webp", bytes: 1000, width: 800, height: 600, taken_at: new Date().toISOString(),
  shows_people: false, shows_minor: false, people: [], ...extra,
});

// A "People served" entry by the current user, sent back by the office with a note.
async function sentBackEntry({ photos = [] } = {}) {
  const clientUuid = uuid();
  const res = await request(ctx.app).post("/field/api/entries").set(HDR).send({
    client_uuid: clientUuid, program_id: ids.program, entry_type_id: ids.served, entry_date: "2026-11-20",
    device_created_at: new Date().toISOString(), note: "First try.", metrics: [{ metric_type_id: ids.peopleServed, value: 12 }],
    location: { source: "program", gps_error: "timeout" }, photos,
  });
  assert.equal(res.status, 201);
  await ctx.db("field_entry").where({ entry_id: res.body.entry_id }).update({ review_status_id: ids.needsUpdate, review_note: "Please count the children too.", reviewed_at: new Date() });
  return { clientUuid, entryId: res.body.entry_id };
}

const fixBody = (extra = {}) => ({
  resubmit_id: uuid(), base_version: 1, program_id: ids.program, entry_date: "2026-11-21",
  note: "Counted again, with the children.", metrics: [{ metric_type_id: ids.peopleServed, value: 19 }], photos: [], ...extra,
});
const resubmit = (clientUuid, body, headers = HDR) => request(ctx.app).post(`/field/api/entries/${clientUuid}/resubmit`).set(headers).send(body);

test("my-entries gives sent-back and still-pending entries what the phone needs to edit them; approved ones get none", async () => {
  const { clientUuid } = await sentBackEntry();
  const res = await request(ctx.app).get("/field/api/my-entries");
  assert.equal(res.status, 200);
  const row = res.body.entries.find((r) => r.client_uuid === clientUuid);
  assert.equal(row.review_status, "Needs update");
  assert.equal(row.review_note, "Please count the children too.");
  assert.equal(row.version_no, 1);
  assert.deepEqual(row.fix, { program_id: ids.program, entry_type_id: ids.served, note: "First try.", metrics: [{ metric_type_id: ids.peopleServed, value: 12 }] });

  const other = await request(ctx.app).post("/field/api/entries").set(HDR).send({
    client_uuid: uuid(), program_id: ids.program, entry_type_id: ids.served, entry_date: today(), device_created_at: new Date().toISOString(),
    metrics: [{ metric_type_id: ids.peopleServed, value: 3 }], location: { source: "program", gps_error: "timeout" },
  });
  const pendingRow = (await request(ctx.app).get("/field/api/my-entries")).body.entries.find((r) => r.client_uuid === other.body.client_uuid);
  assert.equal(pendingRow.review_status, "Pending");
  assert.ok(pendingRow.fix, "a Pending entry can still be edited from the phone (12-04)");
});

test("a fix updates the entry, keeps the old version, goes back to Pending, and new photos with consent can be sent", async () => {
  const { clientUuid, entryId } = await sentBackEntry();
  const photo = photoBody({ shows_people: true, consent_method: "verbal", people: [{ first: "Mele", last: "Tome", is_minor: false }] });
  const body = fixBody({ program_id: ids.otherProgram, photos: [photo] });
  const res = await resubmit(clientUuid, body);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.status, "resubmitted");
  assert.equal(res.body.review_status, "Pending");
  assert.equal(res.body.version_no, 2);
  assert.deepEqual(res.body.photos.map((p) => p.upload_status), ["queued"]);

  const e = await ctx.db("field_entry").where({ entry_id: entryId }).first();
  assert.equal(e.review_status_id, ids.pending);
  assert.equal(e.program_id, ids.otherProgram);
  assert.equal(e.note, "Counted again, with the children.");
  assert.equal(e.version_no, 2);
  assert.equal(e.review_note, null);
  assert.equal(e.reviewed_at, null);
  const metrics = await ctx.db("entry_metric").where({ entry_id: entryId }).select("metric_type_id", "metric_value");
  assert.deepEqual(metrics.map((m) => [m.metric_type_id, Number(m.metric_value)]), [[ids.peopleServed, 19]]);

  const versions = await ctx.db("entry_version").where({ entry_id: entryId }).select("data_snapshot", "edited_by_user_id", "is_conflict");
  assert.equal(versions.length, 1);
  assert.equal(versions[0].edited_by_user_id, alice.user_id);
  assert.equal(versions[0].data_snapshot.note, "First try.");
  assert.equal(versions[0].data_snapshot.review_note, "Please count the children too.");
  assert.equal(versions[0].data_snapshot.program_id, ids.program);

  assert.equal(await count("photo_consent", { photo_id: (await ctx.db("photo").where({ photo_uuid: photo.photo_uuid }).first("photo_id")).photo_id }), 1);
  const audit = await ctx.db("audit_log").where({ table_name: "field_entry", record_id: entryId }).orderBy("audit_id", "desc").first("details", "user_id");
  assert.equal(audit.details.event, "entry_resubmitted");
  assert.equal(audit.user_id, alice.user_id);

  const put = await request(ctx.app).put(`/field/api/photos/${photo.photo_uuid}`).set({ ...HDR, "Content-Type": "image/webp" }).send(WEBP);
  assert.equal(put.status, 200);
});

test("sending the same fix again (lost answer) changes nothing and answers 'already'", async () => {
  const { clientUuid, entryId } = await sentBackEntry();
  const photo = photoBody();
  const body = fixBody({ photos: [photo] });
  assert.equal((await resubmit(clientUuid, body)).status, 200);
  const again = await resubmit(clientUuid, body);
  assert.equal(again.status, 200);
  assert.equal(again.body.status, "already");
  assert.equal(again.body.version_no, 2);
  assert.equal(await count("entry_version", { entry_id: entryId }), 1);
  assert.equal(await count("photo", { entry_id: entryId }), 1);
});

test("only the worker's own sent-back entry, at the version they saw, can be fixed", async () => {
  const { clientUuid, entryId } = await sentBackEntry();

  current = bob;
  assert.equal((await resubmit(clientUuid, fixBody())).status, 404);
  current = alice;

  assert.equal((await resubmit(uuid(), fixBody())).status, 404);
  assert.equal((await resubmit("not-a-uuid", fixBody())).status, 400);

  const stale = await resubmit(clientUuid, fixBody({ base_version: 7 }));
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, "entry_changed");

  // Back in Pending it can still be changed from the phone (12-04: correct a mistake before the
  // office looks), with a new resubmit id and the new version number. Approved: refused.
  assert.equal((await resubmit(clientUuid, fixBody())).status, 200);
  assert.equal(await count("entry_version", { entry_id: entryId }), 1);
  const again = await resubmit(clientUuid, fixBody({ base_version: 2, resubmit_id: uuid() }));
  assert.equal(again.status, 200);
  assert.equal(await count("entry_version", { entry_id: entryId }), 2);
  const mine = (await request(ctx.app).get("/field/api/my-entries")).body.entries.find((r) => r.client_uuid === clientUuid);
  assert.equal(mine.review_status, "Pending");
  assert.ok(mine.fix, "a Pending entry carries what the phone needs to edit it");
  const approvedId = (await ctx.db("review_status").where({ status_name: "Approved" }).first("review_status_id")).review_status_id;
  await ctx.db("field_entry").where({ entry_id: entryId }).update({ review_status_id: approvedId, reviewed_at: new Date() });
  const late = await resubmit(clientUuid, fixBody({ base_version: 3, resubmit_id: uuid() }));
  assert.equal(late.status, 409);
  assert.equal(late.body.error, "not_editable");
  assert.equal(await count("entry_version", { entry_id: entryId }), 2);
  assert.equal((await request(ctx.app).get("/field/api/my-entries")).body.entries.find((r) => r.client_uuid === clientUuid).fix, undefined);

  assert.equal((await resubmit(clientUuid, fixBody(), {})).status, 403);
});

test("a fix follows the same rules as a new entry: numbers for its kind, dates, and at most 5 photos in total", async () => {
  const { clientUuid, entryId } = await sentBackEntry({ photos: [photoBody(), photoBody(), photoBody(), photoBody()] });
  const bad = async (extra, field) => {
    const res = await resubmit(clientUuid, fixBody(extra));
    assert.equal(res.status, 422, JSON.stringify(extra));
    assert.ok(res.body.errors.some((e) => e.field.startsWith(field)), `${field}: ${JSON.stringify(res.body.errors)}`);
  };
  await bad({ metrics: [] }, "metrics");
  await bad({ metrics: [{ metric_type_id: ids.employees, value: 2 }] }, "metrics");
  await bad({ metrics: [{ metric_type_id: ids.peopleServed, value: -1 }] }, "metrics");
  await bad({ entry_date: "2999-01-01" }, "entry_date");
  await bad({ program_id: 999999 }, "program_id");
  await bad({ resubmit_id: "x" }, "resubmit_id");
  await bad({ photos: [photoBody(), photoBody()] }, "photos");
  await bad({ photos: [photoBody({ shows_people: true, people: [] })] }, "photos[0]");

  const e = await ctx.db("field_entry").where({ entry_id: entryId }).first("review_status_id", "version_no");
  assert.deepEqual([e.review_status_id, e.version_no], [ids.needsUpdate, 1]);

  const ok = await resubmit(clientUuid, fixBody({ photos: [photoBody()] }));
  assert.equal(ok.status, 200);
  assert.equal(await count("photo", { entry_id: entryId }), 5);
});
