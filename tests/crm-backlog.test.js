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
const { getTodo } = require("../src/services/todo");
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

test("the Field app link in the CRM menu opens in a new tab", async () => {
  const { agent } = await signIn(creds.editor);
  const page = (await agent.get("/admin")).text;
  assert.match(page, /<a href="\/field"[^>]*target="srca-field-app" rel="noopener"/, "side navigation: its own named tab");
  assert.match(page, /opens in a new tab/);
});

test("menu: Home, Inquiries, Field app on top; Reports, Website, Settings & help groups", async () => {
  const { agent } = await signIn(creds.admin);
  const page = (await agent.get("/admin")).text;
  const nav = page.slice(page.indexOf('aria-label="Staff navigation"'), page.indexOf("</nav>", page.indexOf('aria-label="Staff navigation"')));
  const items = [...nav.matchAll(/staff-nav__heading">([^<]+)<|<a href="([^"]+)"[^>]*>([^<]+)</g)].map((m) => m[1] ? `# ${m[1].replace(/&amp;/g, "&")}` : m[3].replace(/&amp;/g, "&"));
  assert.deepEqual(items, [
    "Home", "Inquiries", "Field app",
    "# Reports", "Field reports", "Program results", "Financial reports",
    "# Website", "Site editor", "Business manager", "Form editor", "Stories", "Programs", "Photo consent",
    "# Settings & help", "Records & lists", "Staff & access", "Activity log", "Help & backups", "Change password",
  ]);
  // One report's page, the All tab and conflicts all belong to Field reports.
  for (const url of ["/admin/entries", "/admin/review?tab=approved"]) {
    assert.match((await agent.get(url)).text, /<a href="\/admin\/review" aria-current="page">Field reports<\/a>/, url);
  }
});

test("Home is a to-do list: overdue / awaiting inquiries, pending / needs update reports, and missing documents", async () => {
  const viewer = (await signIn(creds.viewer)).agent;
  const home = (await viewer.get("/admin")).text.replace(/&amp;/g, "&");
  assert.ok(!home.includes("Live program impact"), "no explanation line under the welcome");
  const row = (text) => home.match(new RegExp(`todo__count">([\\d,]+)</span>\\s*<span class="todo__text">${text}[\\s\\S]*?href="([^"]+)">([A-Za-z]+)`));
  const year = new Date(ctx.clock.t).getUTCFullYear() - 1;
  const expect = [
    ["overdue: no reply", "/admin/inquiries?overdue=1"],
    ["awaiting a first reply", "/admin/inquiries?awaiting=1"],
    ["pending review", "/admin/review?tab=pending"],
    ["sent back for changes", "/admin/review?tab=needs-update"],
    [`documents missing for ${year}`, `/admin/financial?year=${year}`],
  ];
  for (const [text, href] of expect) {
    const m = row(text);
    assert.ok(m, `row: ${text}`);
    assert.equal(m[2], href, text);
    assert.equal(m[3], "View", "viewers only get View");
  }
  assert.equal(row("pending review")[1], "1");
  assert.ok(!home.includes("Drafts waiting to publish"), "viewers don't see drafts");
  assert.ok(!home.includes("phone and office copies differ"), "no conflicts row when there are none");
  assert.ok(!home.includes('class="metric__link"'), "program numbers moved to Program results");

  const editorHome = (await (await signIn(creds.editor)).agent.get("/admin")).text;
  assert.match(editorHome, /href="\/admin\/review\?tab=pending">Review/, "editors get action words");

  const editorTodo = await getTodo(ctx.db, { user_id: creds.editor.userId, role_name: "editor" }, new Date(ctx.clock.t));
  assert.deepEqual(Object.keys(editorTodo.drafts), ["pages", "stories", "programs"]);
  assert.equal(editorTodo.fieldReports.conflicts, null, "conflicts are for admins");
  assert.equal(editorTodo.finance.missing.length, 3);
  const viewerTodo = await getTodo(ctx.db, { user_id: creds.viewer.userId, role_name: "viewer" }, new Date(ctx.clock.t));
  assert.equal(viewerTodo.drafts, null);
});

test("Field reports has status tabs plus an All tab with filters", async () => {
  const { agent } = await signIn(creds.viewer);
  const all = (await agent.get("/admin/entries")).text;
  assert.match(all, /<h1>Field reports<\/h1>/);
  assert.match(all, /href="\/admin\/entries" aria-current="page">All <span class="status-tab__count"><span class="sr-only">\(<\/span>3</);
  assert.match(all, /name="pillar"/);
  const pending = (await agent.get("/admin/review?tab=pending")).text;
  assert.match(pending, /<h1>Field reports<\/h1>/);
  assert.match(pending, /href="\/admin\/entries">All/);
});

test("Program results cards drill down, and the drill-down only counts approved reports", async () => {
  const { agent } = await signIn(creds.viewer);
  const reports = (await agent.get("/admin/reports")).text.replace(/&amp;/g, "&");
  assert.match(reports, /<h1>Program results<\/h1>/);
  const cardHrefs = [...reports.matchAll(/class="metric__link" href="([^"]+)">([^<]+)</g)].map((m) => [m[2], m[1]]);
  assert.deepEqual(cardHrefs, [
    ["People served", "/admin/reports/people-served"],
    ["Jobs reported", "/admin/reports/employees"],
    ["Approved reports", "/admin/review?tab=approved"],
    ["Active programs", "/admin/data/program"],
  ]);
  assert.ok(reports.includes(`href="/admin/entries?status=approved&pillar=${pillarId}"`), "pillar row links to its entries");
  assert.match(reports, /href="\/admin\/entries\?status=approved&from=2026-11-01&to=2026-11-30"|No approved reports in the last 6 months/);

  // Each target page opens with its filter already selected.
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

test("Financial reports: year picker, spending vs the year before, and a documents checklist", async () => {
  const year = new Date(ctx.clock.t).getUTCFullYear() - 1;
  await ctx.db("spending").insert([
    { fiscal_year: year, category: "Backlog test supplies", amount_usd: 1500, pillar_id: pillarId },
    { fiscal_year: year - 1, category: "Backlog test supplies", amount_usd: 1000, pillar_id: pillarId },
  ]);
  const viewer = (await signIn(creds.viewer)).agent;
  const page = await viewer.get("/admin/financial");
  assert.equal(page.status, 200);
  assert.match(page.text, new RegExp(`<option value="${year}" selected>`));
  assert.match(page.text, /Backlog test supplies[\s\S]*?\$1,500[\s\S]*?\$1,000[\s\S]*?\+\$500/);
  assert.equal((page.text.match(/doc-checklist__row--missing/g) || []).length, 3);
  assert.ok(!page.text.includes("Add spending"), "viewers can't add");
  const editor = (await signIn(creds.editor)).agent;
  assert.match((await editor.get(`/admin/financial?year=${year - 1}`)).text, new RegExp(`<option value="${year - 1}" selected>[\\s\\S]*Add spending`));
  assert.equal((await viewer.get("/admin/financial?year=abc")).status, 200, "a bad year falls back to the default");
});

test("inquiries can be filtered to those awaiting a first reply", async () => {
  const { agent } = await signIn(creds.admin);
  const res = await agent.get("/admin/inquiries?awaiting=1");
  assert.equal(res.status, 200);
  assert.match(res.text, /name="awaiting" value="1" checked/);
});

test("list filters apply as soon as a choice changes (Inquiries, Field reports, Financial reports)", async () => {
  const { agent } = await signIn(creds.admin);
  for (const [path, action] of [["/admin/inquiries", "/admin/inquiries"], ["/admin/entries", "/admin/entries"], ["/admin/financial", "/admin/financial"]]) {
    const html = (await agent.get(path)).text;
    assert.match(html, new RegExp(`<form[^>]*action="${action}"[^>]*data-auto-filter`), `${path} filter form opts in`);
    assert.match(html, /<script src="\/js\/staff-filter\.js\?v=\d+" defer><\/script>/, `${path} loads the filter script`);
  }
  const js = await agent.get("/js/staff-filter.js");
  assert.equal(js.status, 200);
  assert.match(js.text, /requestSubmit/);
});

test("Programs and Stories start with an Add button that opens the form; Stories is in the menu", async () => {
  const { agent } = await signIn(creds.editor);
  const programs = (await agent.get("/admin/data/program")).text;
  assert.match(programs, /<details class="add-record">\s*<summary class="btn">Add program<\/summary>/);
  assert.ok(!programs.includes("program or business"));

  const stories = (await agent.get("/admin/data/story")).text;
  assert.match(stories, /<summary class="btn">Add story<\/summary>/);
  assert.match(stories, /Post a new story to the website/);
  assert.match(stories, /<a href="\/admin\/data\/story\?from=menu" aria-current="page">Stories<\/a>/);

  // The "Records and lists" back link shows only when Stories was opened from Records & lists.
  const backLink = /class="back-link" href="\/admin\/data"/;
  assert.doesNotMatch((await agent.get("/admin/data/story?from=menu")).text, backLink, "opened from the menu");
  assert.doesNotMatch((await agent.get("/admin/data/story")).text, backLink, "still from the menu after a reload");
  assert.match((await agent.get("/admin/data")).text, /href="\/admin\/data\/story\?from=records"/);
  assert.match((await agent.get("/admin/data/story?from=records")).text, backLink, "opened from Records & lists");
  assert.match((await agent.get("/admin/data/story")).text, backLink, "remembered after a save or reload");
  assert.match((await agent.get("/admin/data/pillar")).text, backLink, "tables not in the menu always have it");
  await agent.get("/admin/data/story?from=menu");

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
    if (url === "/admin/users") {
      assert.match(page, /class="staff-user-tools"[\s\S]*?>Add user<[\s\S]*?href="\/admin\/users">Cancel<[\s\S]*?>What each role can do</);
    }
    for (const role of ["Administrator", "Staff", "Viewer", "Field staff"]) assert.ok(page.includes(role), `${url} explains ${role}`);
  }
});
