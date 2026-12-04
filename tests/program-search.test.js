"use strict";

// Programs list search and filters (GET /admin/data/program?q=...&f_program_type=...): filters run
// in the database before the 100-row cap, values are checked against the allowed lists, and the
// form keeps what was chosen. q also works on other data tables (their text fields), and on Stories it
// also finds a story by the name of a person linked through a consent record.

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
let provinceA;
let provinceB;
let provinceBName;

test.before(async () => {
  testDb = await startTestDatabase();
  ctx = makeTestApp(testDb.env, { bcryptCost: 4 });
  const db = ctx.db;
  const passwords = createPasswords({ cost: 4 });
  const mfa = createMfa({ key: ctx.config.mfaKey, db });
  for (const roleName of ["viewer", "field"]) {
    const role = await db("role").where({ role_name: roleName }).first("role_id");
    const secret = generateSecret();
    const email = `${roleName}-psearch@example.test`;
    const [u] = await db("staff_user").insert({
      email, first_name: roleName, last_name: "Tester", role_id: role.role_id,
      password_hash: await passwords.hash("a long passphrase 123"), mfa_enabled: true,
    }).returning("user_id");
    await db("staff_user").where({ user_id: u.user_id }).update({ mfa_secret: mfa.encrypt(secret, u.user_id) });
    creds[roleName] = { email, password: "a long passphrase 123", secret, userId: u.user_id };
  }
  const pillar = (await db("pillar").where({ slug: "education" }).first("pillar_id")).pillar_id;
  const provinces = await db("province").orderBy("province_id").limit(2).select("province_id", "province_name");
  [provinceA, provinceB] = provinces.map((p) => p.province_id);
  provinceBName = provinces[1].province_name;
  const base = { pillar_id: pillar, description: "Plain description", latitude: -9.4, longitude: 159.9 };
  await db("program").insert([
    { ...base, program_name: "Zeta Sewing Group", program_type: "business", province_id: provinceA, location_name: "Auki", program_status: "active", is_published: true },
    { ...base, program_name: "Zeta Reading Circle", program_type: "project", province_id: provinceA, location_name: "Honiara", program_status: "planned", is_published: false, description: "Weekly 100% fun_time books" },
    { ...base, program_name: "Zeta Water Tanks", program_type: "project", province_id: provinceB, location_name: "Gizo", program_status: "completed", is_published: true },
  ]);
  // 120 newer filler programs: a match that is older than the newest 100 must still be found.
  await db("program").insert(Array.from({ length: 120 }, (_, i) => ({ ...base, program_name: `Filler ${i}`, program_type: "project", province_id: provinceA, location_name: "Filler town" })));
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

const names = (html) => ["Zeta Sewing Group", "Zeta Reading Circle", "Zeta Water Tanks"].filter((n) => html.includes(n));

test("search finds programs by any text field or lookup label, past the 100-row cap", async () => {
  const viewer = await signIn(creds.viewer);
  const all = await viewer.get("/admin/data/program");
  assert.equal(all.status, 200);
  assert.match(all.text, /id="lf-q"/);
  assert.deepEqual(names(all.text), [], "the three Zeta programs are older than the newest 100");

  assert.deepEqual(names((await viewer.get("/admin/data/program?q=zeta")).text), ["Zeta Sewing Group", "Zeta Reading Circle", "Zeta Water Tanks"]);
  assert.deepEqual(names((await viewer.get("/admin/data/program?q=GIZO")).text), ["Zeta Water Tanks"]); // location, any case
  assert.deepEqual(names((await viewer.get("/admin/data/program?q=fun_time")).text), ["Zeta Reading Circle"]); // description
  // % and _ are matched literally, not as wildcards.
  assert.deepEqual(names((await viewer.get("/admin/data/program?q=100%25")).text), ["Zeta Reading Circle"]);
  assert.match((await viewer.get("/admin/data/program?q=no_such_thing_x")).text, /No records match these filters/);
  // Province name (an fk lookup) is searchable too.
  const byProvince = await viewer.get(`/admin/data/program?q=${encodeURIComponent(provinceBName)}`);
  assert.ok(names(byProvince.text).includes("Zeta Water Tanks"));
});

test("exact filters combine with search, keep their values, and ignore bad input", async () => {
  const viewer = await signIn(creds.viewer);
  let r = await viewer.get("/admin/data/program?q=zeta&f_program_type=project");
  assert.deepEqual(names(r.text), ["Zeta Reading Circle", "Zeta Water Tanks"]);
  assert.match(r.text, /<option value="project" selected>/);
  assert.match(r.text, /value="zeta"/);
  assert.match(r.text, /Clear filters/);

  assert.deepEqual(names((await viewer.get(`/admin/data/program?q=zeta&f_province_id=${provinceB}`)).text), ["Zeta Water Tanks"]);
  assert.deepEqual(names((await viewer.get("/admin/data/program?q=zeta&f_program_status=planned")).text), ["Zeta Reading Circle"]);
  assert.deepEqual(names((await viewer.get("/admin/data/program?q=zeta&f_is_published=no")).text), ["Zeta Reading Circle"]);
  assert.deepEqual(names((await viewer.get("/admin/data/program?q=zeta&f_is_published=yes&f_program_type=business")).text), ["Zeta Sewing Group"]);

  // Values outside the allowed lists are ignored rather than sent to the database.
  r = await viewer.get("/admin/data/program?q=zeta&f_program_type=x'%20OR%201=1--&f_province_id=abc&f_is_published=maybe");
  assert.equal(r.status, 200);
  assert.deepEqual(names(r.text), ["Zeta Sewing Group", "Zeta Reading Circle", "Zeta Water Tanks"]);
});

test("search works on other data tables, and roles without CRM access still cannot open it", async () => {
  const viewer = await signIn(creds.viewer);
  const r = await viewer.get("/admin/data/province?q=" + encodeURIComponent(provinceBName));
  assert.equal(r.status, 200);
  assert.match(r.text, new RegExp(provinceBName));
  const field = await signIn(creds.field);
  assert.equal((await field.get("/admin/data/program?q=zeta")).status, 403);
});

test("stories: search by title, text, pillar or consented person; filter by pillar and status", async () => {
  const db = ctx.db;
  // 12-04: stories belong to a pillar (story.pillar_id), not a program.
  const [jobs, water] = await Promise.all(["jobs", "basic-needs"].map((slug) => db("pillar").where({ slug }).first("pillar_id").then((r) => r.pillar_id)));
  const [s1, s2] = await db("story").insert([
    { story_title: "Kappa First Pressing", body: "The co-op pressed its first oil.", pillar_id: jobs, status: "draft" },
    { story_title: "Kappa Clean Water", body: "Tanks installed before the rains.", pillar_id: water, status: "published", published_at: new Date(), published_by_user_id: creds.viewer.userId },
  ]).returning("story_id").then((rows) => rows.map((r) => r.story_id));
  const [c] = await db("consent").insert({ person_first: "Lusi", person_last: "Tanoa", consent_method: "verbal", recorded_by_user_id: creds.viewer.userId }).returning("consent_id");
  await db("story_consent").insert({ story_id: s2, consent_id: c.consent_id });
  assert.ok(s1 && s2);

  const viewer = await signIn(creds.viewer);
  const titles = (html) => ["Kappa First Pressing", "Kappa Clean Water"].filter((t) => html.includes(t));
  const page = await viewer.get("/admin/data/story?q=kappa");
  assert.equal(page.status, 200);
  assert.match(page.text, /id="lf-q"/);
  assert.match(page.text, /id="lf-pillar_id"/);
  assert.doesNotMatch(page.text, /id="lf-program_id"/);
  assert.match(page.text, /id="lf-status"/);
  assert.deepEqual(titles(page.text), ["Kappa First Pressing", "Kappa Clean Water"]);
  assert.deepEqual(titles((await viewer.get("/admin/data/story?q=before%20the%20rains")).text), ["Kappa Clean Water"]); // story text
  assert.deepEqual(titles((await viewer.get("/admin/data/story?q=job%20creation")).text), ["Kappa First Pressing"]); // pillar name
  assert.deepEqual(titles((await viewer.get("/admin/data/story?q=tanoa")).text), ["Kappa Clean Water"]); // consented person
  assert.deepEqual(titles((await viewer.get("/admin/data/story?q=lusi%20tanoa")).text), ["Kappa Clean Water"]); // full name
  assert.deepEqual(titles((await viewer.get(`/admin/data/story?q=kappa&f_pillar_id=${jobs}`)).text), ["Kappa First Pressing"]);
  assert.deepEqual(titles((await viewer.get("/admin/data/story?q=kappa&f_status=published")).text), ["Kappa Clean Water"]);
});
