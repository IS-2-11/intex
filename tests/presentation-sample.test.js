"use strict";

// scripts/presentation-sample.js: branded sample businesses, two consented stories per pillar with
// stock photos served through /photos/:id, and two years of spending. `remove` undoes all of it,
// including republishing the sample businesses it hid. Also covers the Contact page showing the
// inquiry form first, and the "Which best describes you?" wording.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const request = require("supertest");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp } = require("./helpers/app");
const { createLocalStorage } = require("../src/services/photoStorage");
const { load, remove, countSample, BUSINESSES, STORIES, SPENDING } = require("../scripts/presentation-sample");

let testDb;
let ctx;
let storage;
let oldBusinessId;

test.before(async () => {
  testDb = await startTestDatabase();
  storage = createLocalStorage({ dir: fs.mkdtempSync(path.join(os.tmpdir(), "srca-sample-photos-")) });
  ctx = makeTestApp(testDb.env, { bcryptCost: 4 }, { photoStorage: storage });
  const db = ctx.db;
  const role = await db("role").where({ role_name: "editor" }).first("role_id");
  await db("staff_user").insert({ email: "editor-sample@example.test", first_name: "Ed", last_name: "Itor", role_id: role.role_id, password_hash: "x" });
  const jobs = await db("pillar").where({ slug: "jobs" }).first("pillar_id");
  const province = await db("province").first("province_id");
  const [old] = await db("program").insert({
    program_name: "Old Workshop (sample)", program_type: "business", pillar_id: jobs.pillar_id, description: "[Sample] An older sample business.",
    province_id: province.province_id, location_name: "Somewhere", latitude: -9, longitude: 160, monthly_cost_target: 1000, is_published: true,
  }).returning("program_id");
  oldBusinessId = old.program_id;
});

test.after(async () => {
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
});

test("every story has a photo file and a teller", () => {
  for (const st of STORIES) {
    assert.ok(fs.existsSync(path.join(__dirname, "..", "scripts", "sample-photos", st.photo.file)), st.photo.file);
    assert.ok(st.teller[1].endsWith("(sample)"));
  }
  for (const b of BUSINESSES) {
    const slug = b.name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    assert.ok(fs.existsSync(path.join(__dirname, "..", "public", "assets", "businesses", `${slug}.svg`)), `${slug}.svg`);
  }
});

test("load writes real rows, the public pages show them, and remove undoes everything", async () => {
  const loaded = await load(ctx.db, { storage });
  assert.equal(loaded.businesses, 4);
  assert.equal(loaded.stories, 6);
  assert.equal(loaded.photos, 6);
  assert.equal(loaded.spendingRows, SPENDING.length);
  assert.equal(loaded.hiddenBusinesses, 1);
  await assert.rejects(load(ctx.db, { storage }), /already loaded/);

  // Two published stories per pillar, each with a publishable photo.
  for (const slug of ["education", "basic-needs", "jobs"]) {
    const page = await request(ctx.app).get(`/stories/${slug}`);
    assert.equal((page.text.match(/class="story-entry story-entry--photo"/g) || []).length, 2, slug);
    const photoId = page.text.match(/src="\/photos\/(\d+)"/)[1];
    const photo = await request(ctx.app).get(`/photos/${photoId}`);
    assert.equal(photo.status, 200);
    assert.equal(photo.headers["content-type"], "image/webp");
  }

  // Businesses: logos, taglines and products; the older sample business is hidden; nav lists them.
  const list = await request(ctx.app).get("/businesses");
  for (const b of BUSINESSES) assert.match(list.text, new RegExp(b.name));
  assert.doesNotMatch(list.text, /Old Workshop/);
  assert.match(list.text, /src="\/assets\/businesses\/honiara-stitch-studio\.svg"/);
  assert.doesNotMatch(list.text, /\[Sample\]/);
  const profile = await request(ctx.app).get("/businesses/honiara-stitch-studio");
  assert.match(profile.text, /School uniforms and market bags, sewn by a women-led team\./);
  assert.match(profile.text, /<li>reusable market bags<\/li>/);
  assert.match(profile.text, /Sample business/);
  assert.match(profile.text, /<li><a href="\/businesses\/gizo-timberworks">Gizo Timberworks<\/a><\/li>/);

  // Contact page: four sample named contacts with working mailto links.
  const contact = await request(ctx.app).get("/contact");
  assert.equal((contact.text.match(/href="mailto:[a-z.]+\.sample@example\.org"/g) || []).length, 4);
  assert.match(contact.text, /Mere Tapo/);
  assert.doesNotMatch(contact.text, /Named contact details are pending confirmation/);

  // Financial reports: both years.
  const reports = await request(ctx.app).get("/financial-reports?year=2025");
  assert.match(reports.text, /2026/);
  assert.match(reports.text, /Rainwater tanks and plumbing/);

  // Withdrawing a story's consent still hides it (the public rule is unchanged).
  const story = await ctx.db("story").where({ story_title: STORIES[0].title }).first("story_id");
  const consent = await ctx.db("story_consent").where({ story_id: story.story_id }).first("consent_id");
  await ctx.db("consent").where({ consent_id: consent.consent_id }).update({ withdrawn_at: ctx.db.fn.now() });
  assert.doesNotMatch((await request(ctx.app).get("/stories/education")).text, new RegExp(STORIES[0].title));

  const removed = await remove(ctx.db);
  assert.equal(removed.stories, 6);
  assert.equal(removed.photos, 6);
  assert.equal(removed.spendingRows, SPENDING.length);
  assert.equal(removed.republishedBusinesses, 1);
  const left = await countSample(ctx.db);
  assert.deepEqual({ ...left, profiles: 0 }, { businesses: 0, projects: 0, entries: 0, stories: 0, photos: 0, spendingRows: 0, contacts: 0, profiles: 0 });
  assert.equal(removed.contacts, 4);
  assert.equal((await ctx.db("program").where({ program_id: oldBusinessId }).first("is_published")).is_published, true);
  assert.equal(Number((await ctx.db("spending").count({ n: "*" }).first()).n), 0);
});

test("repeated cleanup preserves a staff decision to unpublish a business", async () => {
  await ctx.db("program").where({ program_id: oldBusinessId }).update({ is_published: true });
  await load(ctx.db, { storage });
  assert.equal((await remove(ctx.db)).republishedBusinesses, 1);
  await ctx.db("program").where({ program_id: oldBusinessId }).update({ is_published: false });
  assert.equal((await remove(ctx.db)).republishedBusinesses, 0);
  const business = await ctx.db("program").where({ program_id: oldBusinessId }).first("is_published");
  assert.equal(business.is_published, false);
});

test("load refuses to add invented spending next to real figures", async () => {
  await ctx.db("spending").insert({ fiscal_year: 2026, category: "Real figure", amount_usd: 10 });
  await assert.rejects(load(ctx.db, { storage }), /Spending rows already exist/);
  await ctx.db("spending").where({ category: "Real figure" }).del();
});

test("the Contact page shows the inquiry form first, with the clearer question", async () => {
  const res = await request(ctx.app).get("/contact");
  assert.equal(res.status, 200);
  assert.match(res.text, /Which best describes you\?/);
  assert.match(res.text, /A foundation or grant funder/);
  assert.match(res.text, /name="from" value="\/contact"/);
  assert.ok(res.text.indexOf('action="/inquire"') < res.text.indexOf("Named contacts"));
});
