"use strict";

// scripts/sample-profiles.js: the six fictional About-page profiles are team_member rows that load
// once, show on /about labelled as samples with their own portraits, and `remove` deletes only them.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const request = require("supertest");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp } = require("./helpers/app");
const { load, remove, countSample, PROFILES } = require("../scripts/sample-profiles");

let testDb;
let ctx;

test.before(async () => {
  testDb = await startTestDatabase();
  ctx = makeTestApp(testDb.env, { bcryptCost: 4 });
  await ctx.db("team_member").insert({
    first_name: "Real", last_name: "Person", role_title: "Board Secretary", member_group: "board", bio: "Keeps minutes.", sort_order: 1,
  });
});

test.after(async () => {
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
});

test("every sample portrait file exists", () => {
  for (const p of PROFILES) assert.ok(fs.existsSync(path.join(__dirname, "..", "public", p.photo_path)), p.photo_path);
});

test("load adds the six profiles once; About shows them labelled; remove deletes only them", async () => {
  assert.deepEqual(await load(ctx.db), { profiles: 6 });
  await assert.rejects(load(ctx.db), /already loaded/);
  assert.deepEqual(await countSample(ctx.db), { profiles: 6 });

  const about = await request(ctx.app).get("/about");
  assert.equal(about.status, 200);
  for (const name of ["Lani Wale", "Peter Nasi", "Ruth Bisi", "Daniel Ramo", "Anna Talo", "Simon Kavo", "Real Person"]) {
    assert.match(about.text, new RegExp(name));
  }
  assert.ok(about.text.includes('src="/assets/sample-portrait-4.webp" alt="Fictional sample headshot of Daniel Ramo"'));
  assert.equal((about.text.match(/<p class="profile__label">Sample profile<\/p>/g) || []).length, 6);
  assert.match(about.text, /Fictional names and portraits are placeholders for layout review/);
  // Samples are not public contacts.
  const contact = await request(ctx.app).get("/contact");
  assert.doesNotMatch(contact.text, /Lani Wale/);

  // Staff replace a sample's portrait: it is no longer a sample, and remove leaves it alone.
  await ctx.db("team_member").where({ first_name: "Lani", last_name: "Wale" }).update({ photo_path: null });
  assert.deepEqual(await remove(ctx.db), { profiles: 5 });
  const left = await ctx.db("team_member").orderBy("first_name").pluck("first_name");
  assert.deepEqual(left, ["Lani", "Real"]);
  const after = await request(ctx.app).get("/about");
  assert.doesNotMatch(after.text, /Sample profile|Fictional names/);
});
