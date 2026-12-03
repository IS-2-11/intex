"use strict";

// Public /stories/:slug pages: only published, reviewed, consented stories from published programs.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const request = require("supertest");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp } = require("./helpers/app");

let testDb;
let ctx;

test.before(async () => {
  testDb = await startTestDatabase();
  ctx = makeTestApp(testDb.env, { bcryptCost: 4 });
  const db = ctx.db;

  const role = await db("role").where({ role_name: "editor" }).first("role_id");
  const [u] = await db("staff_user").insert({
    email: "editor-stories@example.test", first_name: "Esi", last_name: "Editor",
    role_id: role.role_id, password_hash: "x", mfa_enabled: false,
  }).returning("user_id");
  const userId = u.user_id;

  const ed = await db("pillar").where({ slug: "education" }).first("pillar_id");
  const prov = await db("province").first("province_id");
  const program = (name, isPublished) => db("program").insert({
    program_name: name, program_type: "project", pillar_id: ed.pillar_id,
    description: "Reading program", province_id: prov.province_id, location_name: "Honiara",
    latitude: -9.4, longitude: 159.9, program_status: "active", is_published: isPublished,
  }).returning("program_id").then(([r]) => r.program_id);
  const publicProg = await program("Public Reading Circle", true);
  const hiddenProg = await program("Hidden Reading Circle", false);

  const et = await db("entry_type").where({ type_name: "Visit" }).first("entry_type_id");
  const pending = await db("review_status").where({ status_name: "Pending" }).first("review_status_id");
  const [entry] = await db("field_entry").insert({
    client_uuid: crypto.randomUUID(), program_id: publicProg, entry_type_id: et.entry_type_id,
    entry_date: "2026-12-01", location_source: "program", gps_error: "timeout",
    recorded_by_user_id: userId, review_status_id: pending.review_status_id,
    device_created_at: new Date(),
  }).returning("entry_id");

  const story = (title, extra = {}) => db("story").insert({
    story_title: title, body: `${title} body`, program_id: publicProg,
    status: "published", published_by_user_id: userId, published_at: new Date(), ...extra,
  }).returning("story_id").then(([r]) => r.story_id);

  const visibleStory = await story("Visible Story");
  const draftStory = await story("Draft Story", { status: "draft", published_by_user_id: null, published_at: null });
  const hiddenProgramStory = await story("Unpublished Program Story", { program_id: hiddenProg });
  const pendingStory = await story("Pending Review Story", { entry_id: entry.entry_id });
  const withdrawnStory = await story("Withdrawn Consent Story");
  await story("Unconsented Story");

  const recorded = { consent_method: "verbal", recorded_by_user_id: userId };
  const [active, withdrawn] = await db("consent").insert([
    { ...recorded, person_first: "Test", person_last: "Active" },
    { ...recorded, person_first: "Test", person_last: "Withdrawn", withdrawn_at: new Date(), withdrawn_by_user_id: userId },
  ]).returning("consent_id");
  await db("story_consent").insert([
    ...[visibleStory, draftStory, hiddenProgramStory, pendingStory, withdrawnStory]
      .map((storyId) => ({ story_id: storyId, consent_id: active.consent_id })),
    { story_id: withdrawnStory, consent_id: withdrawn.consent_id },
  ]);
});

test.after(async () => {
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
});

test("stories page shows only published, reviewed, consented stories from published programs", async () => {
  const res = await request(ctx.app).get("/stories/education");
  assert.equal(res.status, 200);
  assert.equal((res.text.match(/<h1/g) || []).length, 1);
  assert.match(res.text, /Visible Story/);
  assert.doesNotMatch(res.text, /Draft Story/);
  assert.doesNotMatch(res.text, /Unpublished Program Story/);
  assert.doesNotMatch(res.text, /Pending Review Story/);
  assert.doesNotMatch(res.text, /Withdrawn Consent Story/);
  assert.doesNotMatch(res.text, /Unconsented Story/);
});

test("other pillars do not show education stories, and an unknown pillar is 404", async () => {
  const jobs = await request(ctx.app).get("/stories/jobs");
  assert.equal(jobs.status, 200);
  assert.doesNotMatch(jobs.text, /Visible Story/);
  assert.match(jobs.text, /no public stories in this focus area yet/);
  assert.match(jobs.text, /Program photos courtesy of Solomon Rise &amp; Care Association/);

  const missing = await request(ctx.app).get("/stories/not-a-pillar");
  assert.equal(missing.status, 404);
});
