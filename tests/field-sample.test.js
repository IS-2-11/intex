"use strict";

// scripts/field-sample.js: loads sample programs and field entries as the app role, refuses a second
// load, raises the public numbers by exactly the approved sample totals, and `remove` deletes only
// the sample rows (demo data is left alone), even after staff edited an entry or linked a story.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp } = require("./helpers/app");
const { getPublicMetrics } = require("../src/services/metrics");
const { load, remove, countSample } = require("../scripts/field-sample");

let testDb;
let ctx;
let before;

test.before(async () => {
  testDb = await startTestDatabase({ demo: true });
  ctx = makeTestApp(testDb.env, { bcryptCost: 4 });
  const roles = Object.fromEntries((await ctx.db("role").select("role_name", "role_id")).map((r) => [r.role_name, r.role_id]));
  await ctx.db("staff_user").insert([
    { email: "fsample-admin@example.test", first_name: "Ada", last_name: "Admin", role_id: roles.admin, password_hash: "x" },
    { email: "fsample-editor@example.test", first_name: "Eli", last_name: "Editor", role_id: roles.editor, password_hash: "x" },
  ]);
  before = await getPublicMetrics(ctx.db);
});

test.after(async () => {
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
});

test("load adds the sample once and raises the public numbers by the approved totals", async () => {
  const db = ctx.db;
  const demoPrograms = await db("program").whereRaw("program_name LIKE '%(demo)%'").count({ n: "*" }).first();
  const result = await load(db);
  assert.equal(result.programs, 6);
  assert.equal(result.entries, 22);
  assert.equal(result.approvedEntries, 19);
  assert.ok(result.peopleServed >= 450 && result.peopleServed <= 650, `people served ${result.peopleServed}`);
  assert.ok(result.employees >= 15 && result.employees <= 25, `employees ${result.employees}`);
  await assert.rejects(load(db), /already loaded/);

  const after = await getPublicMetrics(db);
  assert.equal(after.peopleServed - before.peopleServed, result.peopleServed);
  assert.equal(after.employees - before.employees, result.employees);
  assert.equal(after.approvedEntries - before.approvedEntries, result.approvedEntries);
  assert.equal(after.activePrograms - before.activePrograms, 6);

  const programs = await db("program").whereRaw("program_name LIKE '% (sample)'");
  assert.equal(programs.length, 6);
  assert.ok(programs.every((p) => p.is_published && p.program_status === "active" && p.description.startsWith("[Sample]")));
  const kinds = await db("field_entry as fe").join("review_status as rs", "rs.review_status_id", "fe.review_status_id")
    .whereRaw("fe.client_uuid::text LIKE '5a5a5a5a-0000-4000-8000-%'").groupBy("rs.status_name").select("rs.status_name", db.raw("count(*)::int as n"));
  assert.deepEqual(Object.fromEntries(kinds.map((k) => [k.status_name, k.n])), { Approved: 19, Pending: 2, "Needs update": 1 });
  const demoAfter = await db("program").whereRaw("program_name LIKE '%(demo)%'").count({ n: "*" }).first();
  assert.equal(Number(demoAfter.n), Number(demoPrograms.n));
});

test("remove deletes exactly the sample rows, and they can be loaded again", async () => {
  const db = ctx.db;
  const demoEntries = Number((await db("field_entry").whereRaw("client_uuid::text NOT LIKE '5a5a5a5a-0000-4000-8000-%'").count({ n: "*" }).first()).n);
  const removed = await remove(db);
  assert.equal(removed.entries, 22);
  assert.equal(removed.programs, 6);
  assert.deepEqual(await countSample(db), { programs: 0, entries: 0, approvedEntries: 0, peopleServed: 0, employees: 0 });
  assert.equal(Number((await db("field_entry").count({ n: "*" }).first()).n), demoEntries);
  const back = await getPublicMetrics(db);
  assert.equal(back.peopleServed, before.peopleServed);
  assert.equal(back.approvedEntries, before.approvedEntries);
  assert.equal(back.activePrograms, before.activePrograms);

  assert.equal((await load(db)).entries, 22);
});

test("an edited sample entry with a story pointing at it still removes cleanly", async () => {
  const db = ctx.db;
  const entry = await db("field_entry as fe").join("review_status as rs", "rs.review_status_id", "fe.review_status_id")
    .whereRaw("fe.client_uuid::text LIKE '5a5a5a5a-0000-4000-8000-%'").where("rs.status_name", "Approved").first("fe.entry_id");
  const staff = await db("staff_user").where({ email: "fsample-admin@example.test" }).first("user_id");
  const demoProgram = await db("program").whereRaw("program_name LIKE '%(demo)%'").first("program_id");
  await db("entry_version").insert({ entry_id: entry.entry_id, version_num: 2, edited_by_user_id: staff.user_id, data_snapshot: { note: "edited" } });
  const [story] = await db("story").insert({ story_title: "Sample link test", body: "x", program_id: demoProgram.program_id, entry_id: entry.entry_id }).returning("story_id");

  const removed = await remove(db);
  assert.equal(removed.entries, 22);
  assert.equal(removed.programs, 6);
  const kept = await db("story").where({ story_id: story.story_id }).first();
  assert.ok(kept && kept.entry_id === null);
  assert.equal((await countSample(db)).entries, 0);
  await db("story").where({ story_id: story.story_id }).del();
});

test("a sample program that has draft/publish history (content_version) still removes cleanly", async () => {
  // Why: content_version must belong to exactly one page/story/program (CHECK num_nonnulls = 1), so the
  // old "set program_id to NULL" approach would be refused once programs have versions. The history is deleted with the program.
  const db = ctx.db;
  await load(db);
  const staff = await db("staff_user").where({ email: "fsample-editor@example.test" }).first("user_id");
  const prog = await db("program").whereRaw("program_name LIKE '% (sample)'").first("program_id");
  await db("content_version").insert({
    program_id: prog.program_id, version_num: 1, status: "draft", saved_by_user_id: staff.user_id, body_snapshot: JSON.stringify({ description: "edited" }),
  });

  const removed = await remove(db);
  assert.equal(removed.programs, 6);
  assert.equal(await db("program").where({ program_id: prog.program_id }).first(), undefined);
  assert.equal(await db("content_version").where({ program_id: prog.program_id }).first(), undefined);
  assert.equal((await countSample(db)).programs, 0);
});
