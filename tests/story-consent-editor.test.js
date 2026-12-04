"use strict";

// Records & lists > Stories: staff link consent records to a story, and publishing needs at least
// one consent that is not withdrawn (the public story pages hide stories without one).

const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { generateSync, generateSecret } = require("otplib");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp, extractToken } = require("./helpers/app");
const { createPasswords } = require("../src/services/passwords");
const { createMfa } = require("../src/services/mfa");

let testDb;
let ctx;
let editorCreds;
let programId;
let pillarId;
let activeConsent;
let withdrawnConsent;

test.before(async () => {
  testDb = await startTestDatabase();
  ctx = makeTestApp(testDb.env, { bcryptCost: 4 });
  const db = ctx.db;
  const passwords = createPasswords({ cost: 4 });
  const mfa = createMfa({ key: ctx.config.mfaKey, db });

  const role = await db("role").where({ role_name: "editor" }).first("role_id");
  const secret = generateSecret();
  const [u] = await db("staff_user").insert({
    email: "editor-story-consent@example.test", first_name: "Ema", last_name: "Editor", role_id: role.role_id,
    password_hash: await passwords.hash("a long passphrase 123"), mfa_enabled: true,
  }).returning("user_id");
  await db("staff_user").where({ user_id: u.user_id }).update({ mfa_secret: mfa.encrypt(secret, u.user_id) });
  editorCreds = { email: "editor-story-consent@example.test", password: "a long passphrase 123", secret };

  const ed = await db("pillar").where({ slug: "education" }).first("pillar_id");
  const prov = await db("province").first("province_id");
  const [prog] = await db("program").insert({
    program_name: "Consent Test Reading Circle", program_type: "project", pillar_id: ed.pillar_id,
    description: "Reading program", province_id: prov.province_id, location_name: "Honiara",
    latitude: -9.4, longitude: 159.9, program_status: "active", is_published: true,
  }).returning("program_id");
  programId = prog.program_id;
  pillarId = ed.pillar_id; // 12-04: the story form asks for the pillar, not a program

  const recorded = { consent_method: "verbal", recorded_by_user_id: u.user_id };
  const [a, w] = await db("consent").insert([
    { ...recorded, person_first: "Test", person_last: "Active" },
    { ...recorded, person_first: "Test", person_last: "Withdrawn", withdrawn_at: new Date(), withdrawn_by_user_id: u.user_id },
  ]).returning("consent_id");
  activeConsent = a.consent_id;
  withdrawnConsent = w.consent_id;
});

test.after(async () => {
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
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

test("publishing a story needs an active consent; linked consents are saved and the story goes public", async () => {
  // Stories are saved as drafts first (D-065): consent is checked at "Publish live", and the links are
  // written to the live story at that moment.
  const editor = await signIn(editorCreds);
  const page = await editor.get("/admin/data/story");
  assert.equal(page.status, 200);
  assert.match(page.text, /Test Active \(verbal/);
  assert.match(page.text, /Test Withdrawn \(verbal, [0-9-]+\) \(withdrawn\)/);
  const csrf = extractToken(page.text);
  const base = { _csrf: csrf, story_title: "Consent Linked Story", body: "A reading story.", pillar_id: pillarId };

  // A draft may be saved without consent (it is hidden), but it cannot be published without one.
  const draft = await editor.post("/admin/data/story").type("form").send(base);
  assert.equal(draft.status, 303);
  const story = await ctx.db("story").where({ story_title: "Consent Linked Story" }).first("story_id", "status");
  assert.equal(story.status, "draft");
  const none = await editor.post(`/admin/data/story/${story.story_id}/publish`).type("form").send(base);
  assert.equal(none.status, 422);
  assert.match(none.text, /needs at least one consent record that has not been withdrawn/);
  // Only a withdrawn consent: refused. Active + withdrawn is refused too: the public page would hide it anyway.
  const onlyWithdrawn = await editor.post(`/admin/data/story/${story.story_id}/publish`).type("form").send({ ...base, consent_ids: String(withdrawnConsent) });
  assert.equal(onlyWithdrawn.status, 422);
  const mixed = await editor.post(`/admin/data/story/${story.story_id}/publish`).send(`${new URLSearchParams(base)}&consent_ids=${activeConsent}&consent_ids=${withdrawnConsent}`)
    .set("Content-Type", "application/x-www-form-urlencoded");
  assert.equal(mixed.status, 422);
  assert.match(mixed.text, /can(&#39;|')t be linked to a withdrawn consent/);
  assert.equal((await ctx.db("story").where({ story_id: story.story_id }).first("status")).status, "draft");

  // Active consent only: published, link saved, shown publicly.
  const ok = await editor.post(`/admin/data/story/${story.story_id}/publish`).type("form").send({ ...base, consent_ids: String(activeConsent) });
  assert.equal(ok.status, 303);
  assert.equal((await ctx.db("story").where({ story_id: story.story_id }).first("status")).status, "published");
  const links = await ctx.db("story_consent").where({ story_id: story.story_id }).orderBy("consent_id").pluck("consent_id");
  assert.deepEqual(links, [activeConsent]);
  assert.match((await request(ctx.app).get("/stories/education")).text, /Consent Linked Story/);

  // Publishing again with no consents ticked is refused and keeps the links.
  const unlink = await editor.post(`/admin/data/story/${story.story_id}/publish`).type("form").send({ ...base });
  assert.equal(unlink.status, 422);
  assert.deepEqual(await ctx.db("story_consent").where({ story_id: story.story_id }).pluck("consent_id"), [activeConsent]);

  // Unpublish hides it from the public page.
  const down = await editor.post(`/admin/data/story/${story.story_id}/unpublish`).type("form").send({ _csrf: csrf });
  assert.equal(down.status, 303);
  assert.doesNotMatch((await request(ctx.app).get("/stories/education")).text, /Consent Linked Story/);
});

test("a consent id that does not exist is refused", async () => {
  const editor = await signIn(editorCreds);
  const page = await editor.get("/admin/data/story");
  const res = await editor.post("/admin/data/story").type("form").send({
    _csrf: extractToken(page.text), story_title: "Bad Link", body: "x", pillar_id: pillarId, status: "draft", consent_ids: "999999",
  });
  assert.equal(res.status, 422);
  assert.match(res.text, /was not found/);
});
