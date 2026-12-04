"use strict";

// CRM product-backlog items (Dec 2026):
//   - impact report cards drill down to the records behind each number (/admin/reports/:metric)
//   - sign in lands each role in the right place (field staff -> field app, others -> CRM)
//   - the Field app link in the CRM opens in a new tab, so the CRM stays open
//   - "Add program" / "Add story" button opens the create form; Stories has its own nav entry
//   - role explanation on Staff & access and Help
//   - inquiries can be filtered to "awaiting a first reply"

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const request = require("supertest");
const { generateSync, generateSecret } = require("otplib");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp, extractToken } = require("./helpers/app");
const { createPasswords } = require("../src/services/passwords");
const { createMfa } = require("../src/services/mfa");
const { getMetricBreakdown } = require("../src/services/metrics");
const { landingFor } = require("../src/routes/auth");

let testDb;
let ctx;
const creds = {};
let programId;
let pillarId;

test.before(async () => {
  testDb = await startTestDatabase();
  ctx = makeTestApp(testDb.env, { bcryptCost: 4 });
  const db = ctx.db;
  const passwords = createPasswords({ cost: 4 });
  const mfa = createMfa({ key: ctx.config.mfaKey, db });
  for (const roleName of ["admin", "editor", "viewer", "field"]) {
    const role = await db("role").where({ role_name: roleName }).first("role_id");
    const secret = generateSecret();
    const email = `${roleName}-backlog@example.test`;
    const [u] = await db("staff_user").insert({
      email, first_name: roleName, last_name: "Tester", role_id: role.role_id,
      password_hash: await passwords.hash("a long passphrase 123"), mfa_enabled: true,
    }).returning("user_id");
    await db("staff_user").where({ user_id: u.user_id }).update({ mfa_secret: mfa.encrypt(secret, u.user_id) });
    creds[roleName] = { email, password: "a long passphrase 123", secret, userId: u.user_id };
  }
  pillarId = (await db("pillar").where({ slug: "education" }).first("pillar_id")).pillar_id;
  const provinceId = (await db("province").first("province_id")).province_id;
  const [prog] = await db("program").insert({
    program_name: "Backlog Test Library", program_type: "project", pillar_id: pillarId,
    description: "Library", province_id: provinceId, location_name: "Honiara",
    latitude: -9.4, longitude: 159.9, program_status: "active", is_published: true,
  }).returning("program_id");
  programId = prog.program_id;

  // Two approved reports (12 + 30 people served) and one pending (500, must NOT be counted).
  const status = async (name) => (await db("review_status").where({ status_name: name }).first("review_status_id")).review_status_id;
  const typeId = (await db("entry_type").where({ type_name: "People served" }).first("entry_type_id")).entry_type_id;
  const metricId = (await db("metric_type").where({ metric_name: "people_served" }).first("metric_type_id")).metric_type_id;
  const add = async (statusName, date, value) => {
    const [e] = await db("field_entry").insert({
      client_uuid: crypto.randomUUID(), program_id: programId, entry_type_id: typeId, entry_date: date,
      location_source: "program", gps_error: "unavailable", recorded_by_user_id: creds.field.userId,
      review_status_id: await status(statusName), device_created_at: new Date(),
    }).returning("entry_id");
    await db("entry_metric").insert({ entry_id: e.entry_id, metric_type_id: metricId, metric_value: value });
  };
  await add("Approved", "2026-11-02", 12);
  await add("Approved", "2026-11-20", 30);
  await add("Pending", "2026-11-21", 500);
});

test.after(async () => {
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
});

// Signs in through the real login + MFA forms. `next` is the ?next= the login page was opened with.
async function signIn(c, next = "") {
  const agent = request.agent(ctx.app);
  const lp = await agent.get(next ? `/login?next=${encodeURIComponent(next)}` : "/login");
  await agent.post("/login").type("form").send({ _csrf: extractToken(lp.text), email: c.email, password: c.password, next });
  const mp = await agent.get("/mfa/verify");
  ctx.clock.t += 31000;
  const code = generateSync({ secret: c.secret, epoch: ctx.clock.t / 1000 });
  const done = await agent.post("/mfa/verify").type("form").send({ _csrf: extractToken(mp.text), code });
  assert.equal(done.status, 303);
  return { agent, location: done.headers.location };
}

test("sign in: field staff land in the field app, other roles in the CRM, even with a ?next= they can't open", async () => {
  assert.equal((await signIn(creds.field)).location, "/field");
  assert.equal((await signIn(creds.field, "/admin/reports")).location, "/field");
  assert.equal((await signIn(creds.admin)).location, "/admin");
  assert.equal((await signIn(creds.viewer)).location, "/admin");
  assert.equal((await signIn(creds.viewer, "/field")).location, "/admin");
  assert.equal((await signIn(creds.editor, "/admin/reports")).location, "/admin/reports");

  const field = { role_name: "field" };
  assert.equal(landingFor(field, "/account/password"), "/account/password");
  assert.equal(landingFor(field, "/fieldwork"), "/field", "only the real /field path counts");
  assert.equal(landingFor({ role_name: "editor" }, "/field"), "/field");
});

test("field staff who open /admin are sent to the field app; other admin pages stay 403", async () => {
  const { agent } = await signIn(creds.field);
  const home = await agent.get("/admin");
  assert.equal(home.status, 303);
  assert.equal(home.headers.location, "/field");
  assert.equal((await agent.get("/admin/reports/people-served")).status, 403);
});

test("the Field app link in the CRM opens in a new tab", async () => {
  const { agent } = await signIn(creds.editor);
  const page = (await agent.get("/admin")).text;
  assert.match(page, /<a href="\/field"[^>]*target="_blank" rel="noopener"/, "side navigation");
  assert.match(page, /<a class="card action-card" href="\/field" target="_blank" rel="noopener"/, "dashboard card");
  assert.match(page, /opens in a new tab/);
});

test("impact report cards link to their drill-down, and the drill-down only counts approved reports", async () => {
  const { agent } = await signIn(creds.viewer);
  const reports = (await agent.get("/admin/reports")).text.replace(/&amp;/g, "&");
  // Impact reports cards, left to right, and where each one leads.
  const cardHrefs = [...reports.matchAll(/class="metric__link" href="([^"]+)">([^<]+)</g)].map((m) => [m[2], m[1]]);
  assert.deepEqual(cardHrefs, [
    ["Overdue inquiries", "/admin/inquiries?overdue=1"],
    ["Pending review", "/admin/review?tab=pending"],
    ["Needs update", "/admin/review?tab=needs-update"],
    ["Approved reports", "/admin/review?tab=approved"],
    ["Employees reported", "/admin/reports/employees"],
  ]);
  for (const href of cardHrefs.map(([, h]) => h)) {
    assert.ok(reports.includes(`href="${href}"`), `report card links to ${href}`);
  }
  assert.ok(reports.includes(`href="/admin/entries?status=approved&pillar=${pillarId}"`), "pillar row links to its entries");
  assert.match(reports, /href="\/admin\/entries\?status=approved&from=2026-11-01&to=2026-11-30"|No approved reports in the last 6 months/);

  const home = (await agent.get("/admin")).text.replace(/&amp;/g, "&");
  const homeCards = [...home.matchAll(/class="metric__link" href="([^"]+)">([^<]+)</g)].map((m) => m[2]);
  assert.deepEqual(homeCards.slice(-3), ["Overdue inquiries", "Awaiting a first reply", "Inquiries received"], "inquiry cards order");
  assert.ok(home.includes('href="/admin/inquiries?awaiting=1"'), "dashboard inquiry card drills down");

  // Each card's target page opens with its filter already selected.
  assert.match((await agent.get("/admin/inquiries?overdue=1")).text, /name="overdue" value="1" checked/);
  for (const tab of ["pending", "needs-update", "approved"]) {
    assert.match((await agent.get(`/admin/review?tab=${tab}`)).text, new RegExp(`href="/admin/review\\?tab=${tab}" aria-current="page"`));
  }

  const drill = await agent.get("/admin/reports/people-served");
  assert.equal(drill.status, 200);
  assert.match(drill.text, /People served: 42/);
  assert.match(drill.text, /Backlog Test Library/);
  assert.ok(drill.text.includes(`/admin/entries?status=approved&program=${programId}`));
  assert.equal((await agent.get("/admin/reports/not-a-metric")).status, 404);

  const data = await getMetricBreakdown(ctx.db, "people-served");
  assert.equal(data.total, 42);
  assert.equal(data.recent.length, 2);
  assert.equal(await getMetricBreakdown(ctx.db, "nope"), null);
});

test("inquiries can be filtered to those awaiting a first reply", async () => {
  const { agent } = await signIn(creds.admin);
  const res = await agent.get("/admin/inquiries?awaiting=1");
  assert.equal(res.status, 200);
  assert.match(res.text, /name="awaiting" value="1" checked/);
});

test("Programs and Stories start with an Add button that opens the form; Stories is in the menu", async () => {
  const { agent } = await signIn(creds.editor);
  const programs = (await agent.get("/admin/data/program")).text;
  assert.match(programs, /<details class="add-record">\s*<summary class="btn">Add program<\/summary>/);
  assert.ok(!programs.includes("program or business"));

  const stories = (await agent.get("/admin/data/story")).text;
  assert.match(stories, /<summary class="btn">Add story<\/summary>/);
  assert.match(stories, /Post a new story to the website/);
  assert.match(stories, /<a href="\/admin\/data\/story" aria-current="page">Stories<\/a>/);
  assert.match(stories, /<a href="\/admin\/review">Reports<\/a>/, "menu tab is named Reports");

  // A save that fails validation comes back with the form already open.
  const csrf = extractToken(stories);
  const bad = await agent.post("/admin/data/story").type("form").send({ _csrf: csrf, story_title: "", body: "", program_id: programId });
  assert.equal(bad.status, 422);
  assert.match(bad.text, /<details class="add-record" open>/);

  // Viewers can read but get no Add button.
  const viewer = (await signIn(creds.viewer)).agent;
  assert.ok(!(await viewer.get("/admin/data/program")).text.includes("Add program"));
});

test("Staff & access and Help explain the four roles", async () => {
  const { agent } = await signIn(creds.admin);
  for (const url of ["/admin/users", "/admin/help"]) {
    const page = (await agent.get(url)).text;
    assert.match(page, /What each role can do/);
    for (const role of ["Administrator", "Editor", "Viewer", "Field staff"]) assert.ok(page.includes(role), `${url} explains ${role}`);
  }
});
