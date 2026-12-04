"use strict";

// Site editing: drafts never change the public site (D-065). Pages, stories and programs are saved
// as content_version drafts; only "Publish live" changes what visitors see; history + restore;
// unpublish; role checks; every successful POST is a 303 redirect.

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
const creds = {};
let programId;
let consentId;
let pillarId;
let provinceId;

test.before(async () => {
  testDb = await startTestDatabase();
  ctx = makeTestApp(testDb.env, { bcryptCost: 4 });
  const db = ctx.db;
  const passwords = createPasswords({ cost: 4 });
  const mfa = createMfa({ key: ctx.config.mfaKey, db });
  for (const roleName of ["editor", "viewer", "field"]) {
    const role = await db("role").where({ role_name: roleName }).first("role_id");
    const secret = generateSecret();
    const email = `${roleName}-drafts@example.test`;
    const [u] = await db("staff_user").insert({
      email, first_name: roleName, last_name: "Tester", role_id: role.role_id,
      password_hash: await passwords.hash("a long passphrase 123"), mfa_enabled: true,
    }).returning("user_id");
    await db("staff_user").where({ user_id: u.user_id }).update({ mfa_secret: mfa.encrypt(secret, u.user_id) });
    creds[roleName] = { email, password: "a long passphrase 123", secret, userId: u.user_id };
  }
  const ed = await db("pillar").where({ slug: "education" }).first("pillar_id");
  pillarId = ed.pillar_id;
  provinceId = (await db("province").first("province_id")).province_id;
  const [prog] = await db("program").insert({
    program_name: "Drafts Test Reading Circle", program_type: "project", pillar_id: pillarId,
    description: "Reading program", province_id: provinceId, location_name: "Honiara",
    latitude: -9.4, longitude: 159.9, program_status: "active", is_published: true,
  }).returning("program_id");
  programId = prog.program_id;
  const [c] = await db("consent").insert({ person_first: "Dee", person_last: "Active", consent_method: "verbal", recorded_by_user_id: creds.editor.userId }).returning("consent_id");
  consentId = c.consent_id;
});

test.after(async () => {
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
});

async function signIn(c) {
  const agent = request.agent(ctx.app);
  const lp = await agent.get("/login");
  await agent.post("/login").type("form").send({ _csrf: extractToken(lp.text), email: c.email, password: c.password });
  const mp = await agent.get("/mfa/verify");
  ctx.clock.t += 31000;
  const code = generateSync({ secret: c.secret, epoch: ctx.clock.t / 1000 });
  const done = await agent.post("/mfa/verify").type("form").send({ _csrf: extractToken(mp.text), code });
  assert.equal(done.status, 303);
  return agent;
}

const csrfOf = async (agent, url) => extractToken((await agent.get(url)).text);

test("page: a saved draft never changes the public page; publish and restore behave", async () => {
  const editor = await signIn(creds.editor);
  const csrf = await csrfOf(editor, "/admin/content/home");
  const form = (title, body) => ({ _csrf: csrf, title, body });

  // Never published: the public home page shows no highlight card (the built-in default, as before).
  assert.doesNotMatch((await request(ctx.app).get("/")).text, /Live Title One/);

  const v1 = await editor.post("/admin/content/home/publish").type("form").send(form("Live Title One", "Live body one"));
  assert.equal(v1.status, 303);
  assert.match((await request(ctx.app).get("/")).text, /Live Title One/);

  // Save a draft v2: the public still shows v1; the edit page shows both and the status line.
  const d2 = await editor.post("/admin/content/home/draft").type("form").send(form("Draft Title Two", "Draft body two"));
  assert.equal(d2.status, 303);
  let pub = (await request(ctx.app).get("/")).text;
  assert.match(pub, /Live Title One/);
  assert.doesNotMatch(pub, /Draft Title Two/);
  const edit = await editor.get("/admin/content/home");
  assert.match(edit.text, /Live on the website now/);
  assert.match(edit.text, /Your draft \(not public yet\)/);
  assert.match(edit.text, /Draft waiting to be published/);
  assert.match(edit.text, /Live Title One/);
  assert.match(edit.text, /Draft Title Two/);
  const list = await editor.get("/admin/content");
  assert.match(list.text, /Home page: highlight card/);
  assert.match(list.text, /Not set up yet \(showing the default text\)/); // the About block was never touched
  assert.doesNotMatch(list.text, /uninitialized/);

  // Publish v2 (the form text is the same as the waiting draft, so no duplicate version).
  const p2 = await editor.post("/admin/content/home/publish").type("form").send(form("Draft Title Two", "Draft body two"));
  assert.equal(p2.status, 303);
  pub = (await request(ctx.app).get("/")).text;
  assert.match(pub, /Draft Title Two/);
  assert.equal(Number((await ctx.db("content_version as cv").join("page as p", "p.page_id", "cv.page_id").where("p.slug", "home").count({ n: "*" }).first()).n), 2);

  // Restore v1 to a draft: the public still shows v2; a NEW version v3 is a draft.
  const ver1 = await ctx.db("content_version as cv").join("page as p", "p.page_id", "cv.page_id").where({ "p.slug": "home", "cv.version_num": 1 }).first("cv.version_id");
  const r = await editor.post(`/admin/content/home/restore/${ver1.version_id}`).type("form").send({ _csrf: csrf });
  assert.equal(r.status, 303);
  assert.match((await request(ctx.app).get("/")).text, /Draft Title Two/);
  assert.doesNotMatch((await request(ctx.app).get("/")).text, /Live Title One/);
  const v3 = await ctx.db("content_version as cv").join("page as p", "p.page_id", "cv.page_id").where({ "p.slug": "home", "cv.version_num": 3 }).first("cv.status");
  assert.equal(v3.status, "draft");

  // Audit entries exist for save, publish and restore.
  const events = (await ctx.db("audit_log").where({ table_name: "page" }).pluck("details")).map((d) => (typeof d === "string" ? JSON.parse(d) : d).event);
  for (const e of ["page_draft_saved", "page_published", "page_version_restored"]) assert.ok(events.includes(e), e);
});

test("page: an invalid draft is refused with 422 and keeps the typed text", async () => {
  const editor = await signIn(creds.editor);
  const csrf = await csrfOf(editor, "/admin/content/about");
  const bad = await editor.post("/admin/content/about/draft").type("form").send({ _csrf: csrf, title: "", body: "Keep me please" });
  assert.equal(bad.status, 422);
  assert.match(bad.text, /Keep me please/);
});

const storyBody = (csrf, extra = {}) => ({ _csrf: csrf, story_title: "Drafts Story", body: "Original story text", pillar_id: String(pillarId), consent_ids: String(consentId), ...extra });

test("story: hidden draft on create, publish, edit as draft, history, unpublish", async () => {
  const editor = await signIn(creds.editor);
  const csrf = await csrfOf(editor, "/admin/data/story");
  const publicText = async () => (await request(ctx.app).get("/stories/education")).text;

  const created = await editor.post("/admin/data/story").type("form").send(storyBody(csrf));
  assert.equal(created.status, 303);
  const story = await ctx.db("story").where({ story_title: "Drafts Story" }).first();
  assert.equal(story.status, "draft");
  assert.doesNotMatch(await publicText(), /Original story text/);
  const landed = await editor.get(created.headers.location);
  assert.match(landed.text, /Saved as a hidden draft/);
  assert.match(landed.text, /Not published yet/);

  const pub = await editor.post(`/admin/data/story/${story.story_id}/publish`).type("form").send(storyBody(csrf));
  assert.equal(pub.status, 303);
  assert.match(await publicText(), /Original story text/);
  assert.equal((await ctx.db("story").where({ story_id: story.story_id }).first()).status, "published");

  // Edit as draft: public text unchanged, and the edit page shows live vs draft.
  const d = await editor.post(`/admin/data/story/${story.story_id}`).type("form").send(storyBody(csrf, { body: "Changed story text" }));
  assert.equal(d.status, 303);
  const t = await publicText();
  assert.match(t, /Original story text/);
  assert.doesNotMatch(t, /Changed story text/);
  const edit = await editor.get(`/admin/data/story?edit=${story.story_id}`);
  assert.match(edit.text, /Draft waiting to be published/);
  assert.match(edit.text, /Changed story text/);
  assert.match(edit.text, /Original story text/);
  assert.match(edit.text, /<td>Education<\/td>/); // pillar name, not its number (12-04: stories belong to a pillar)

  // Publish the draft: the public shows the new text.
  const pub2 = await editor.post(`/admin/data/story/${story.story_id}/publish`).type("form").send(storyBody(csrf, { body: "Changed story text" }));
  assert.equal(pub2.status, 303);
  assert.match(await publicText(), /Changed story text/);

  // A third saved version, then 3 versions in the history.
  await editor.post(`/admin/data/story/${story.story_id}`).type("form").send(storyBody(csrf, { body: "Third try" }));
  assert.equal(Number((await ctx.db("content_version").where({ story_id: story.story_id }).count({ n: "*" }).first()).n), 3);
  const hist = await editor.get(`/admin/data/story?edit=${story.story_id}`);
  assert.match(hist.text, /Restore to draft/);
  assert.match(hist.text, /v3/);

  // Restore v1 into a draft (v4): public unchanged.
  const v1 = await ctx.db("content_version").where({ story_id: story.story_id, version_num: 1 }).first("version_id");
  const rs = await editor.post(`/admin/data/story/${story.story_id}/restore/${v1.version_id}`).type("form").send({ _csrf: csrf });
  assert.equal(rs.status, 303);
  assert.match(await publicText(), /Changed story text/);

  // Unpublish hides it and records withdrawn_at; the record and history stay.
  const down = await editor.post(`/admin/data/story/${story.story_id}/unpublish`).type("form").send({ _csrf: csrf });
  assert.equal(down.status, 303);
  assert.doesNotMatch(await publicText(), /Changed story text/);
  const after = await ctx.db("story").where({ story_id: story.story_id }).first();
  assert.equal(after.status, "withdrawn");
  assert.ok(after.withdrawn_at);
});

test("program: hidden draft on create, publish, edit as draft, history, unpublish", async () => {
  const editor = await signIn(creds.editor);
  const csrf = await csrfOf(editor, "/admin/data/program");
  const body = (extra = {}) => ({
    _csrf: csrf, program_name: "Drafts Test Clinic", program_type: "project", pillar_id: String(pillarId), description: "First description",
    province_id: String(provinceId), location_name: "Auki", latitude: "", longitude: "", program_status: "active", monthly_cost_target: "", ...extra,
  });
  const row = () => ctx.db("program").where({ program_name: "Drafts Test Clinic" }).first();
  // "Public" for a program means is_published = true (the public site only reads those rows).
  const activeCount = async () => Number((await ctx.db("program").where({ is_published: true }).count({ n: "*" }).first()).n);
  const before = await activeCount();

  assert.equal((await editor.post("/admin/data/program").type("form").send(body())).status, 303);
  const prog = await row();
  assert.equal(prog.is_published, false);
  assert.equal(await activeCount(), before); // hidden: not counted publicly

  assert.equal((await editor.post(`/admin/data/program/${prog.program_id}/publish`).type("form").send(body())).status, 303);
  assert.equal((await row()).is_published, true);
  assert.equal(await activeCount(), before + 1);

  // Edit as draft: the live record keeps the old description.
  assert.equal((await editor.post(`/admin/data/program/${prog.program_id}`).type("form").send(body({ description: "Second description" }))).status, 303);
  assert.equal((await row()).description, "First description");
  const edit = await editor.get(`/admin/data/program?edit=${prog.program_id}`);
  assert.match(edit.text, /Draft waiting to be published/);
  assert.match(edit.text, /Second description/);

  assert.equal((await editor.post(`/admin/data/program/${prog.program_id}/publish`).type("form").send(body({ description: "Second description" }))).status, 303);
  assert.equal((await row()).description, "Second description");

  await editor.post(`/admin/data/program/${prog.program_id}`).type("form").send(body({ description: "Third description" }));
  assert.equal(Number((await ctx.db("content_version").where({ program_id: prog.program_id }).count({ n: "*" }).first()).n), 3);
  assert.equal((await row()).description, "Second description");

  assert.equal((await editor.post(`/admin/data/program/${prog.program_id}/unpublish`).type("form").send({ _csrf: csrf })).status, 303);
  assert.equal((await row()).is_published, false);
  assert.equal(await activeCount(), before);

  // The old Published checkbox is gone from the form, so it can't be a second way to publish.
  assert.doesNotMatch(edit.text, /name="is_published"/);
});

test("viewer and field roles get 403 on save-draft, publish, restore and unpublish", async () => {
  const storyRow = await ctx.db("story").where({ story_title: "Drafts Story" }).first("story_id");
  const verId = (await ctx.db("content_version").where({ story_id: storyRow.story_id }).first("version_id")).version_id;
  const pageVer = (await ctx.db("content_version").whereNotNull("page_id").first("version_id")).version_id;
  for (const role of ["viewer", "field"]) {
    const agent = await signIn(creds[role]);
    // Viewers can open the editor pages to read them; field staff cannot, so use the viewer's token (or none for field).
    const csrf = role === "viewer" ? await csrfOf(agent, "/admin/content/home") : "x";
    const posts = [
      "/admin/content/home/draft", "/admin/content/home/publish", `/admin/content/home/restore/${pageVer}`,
      `/admin/data/story/${storyRow.story_id}`, `/admin/data/story/${storyRow.story_id}/publish`,
      `/admin/data/story/${storyRow.story_id}/restore/${verId}`, `/admin/data/story/${storyRow.story_id}/unpublish`,
      "/admin/data/program/1", "/admin/data/program/1/publish", "/admin/data/program/1/unpublish",
    ];
    for (const url of posts) {
      const res = await agent.post(url).type("form").send({ _csrf: csrf, title: "x", body: "x" });
      assert.equal(res.status, 403, `${role} ${url}`);
    }
  }
  assert.equal((await ctx.db("story").where({ story_id: storyRow.story_id }).first()).status, "withdrawn"); // untouched since the previous test
});
