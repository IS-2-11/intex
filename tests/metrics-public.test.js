// Tests for public pages and impact numbers:
//   - W-08/P-02: the essential-cookies notice and the accessibility page
//   - W-02/P-05: the public home page shows ONLY approved field-report numbers (with an as-of
//     date) while the staff dashboard sees every status
//   - W-03: public contacts, About page profiles and published partners
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const request = require("supertest");
const { generateSync, generateSecret } = require("otplib");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp, extractToken } = require("./helpers/app");
const { createPasswords } = require("../src/services/passwords");
const { createMfa } = require("../src/services/mfa");

let testDb;
let ctx;
let staffCreds;
let ids;

test.before(async () => {
  testDb = await startTestDatabase();
  ctx = makeTestApp(testDb.env, { bcryptCost: 4 });
  const passwords = createPasswords({ cost: 4 });
  const mfa = createMfa({ key: ctx.config.mfaKey, db: ctx.db });
  const role = await ctx.db("role").where({ role_name: "viewer" }).first("role_id");
  const secret = generateSecret();
  const [u] = await ctx.db("staff_user").insert({
    email: "viewer-metrics@example.test",
    first_name: "Vera",
    last_name: "Viewer",
    role_id: role.role_id,
    password_hash: await passwords.hash("a long passphrase 123"),
    mfa_enabled: true,
  }).returning("user_id");
  await ctx.db("staff_user").where({ user_id: u.user_id }).update({ mfa_secret: mfa.encrypt(secret, u.user_id) });
  staffCreds = { userId: u.user_id, email: "viewer-metrics@example.test", password: "a long passphrase 123", secret };

  const [ed] = await ctx.db("pillar").where({ slug: "education" }).select("pillar_id");
  const [prov] = await ctx.db("province").select("province_id").limit(1);
  const [prog] = await ctx.db("program").insert({
    program_name: "Honiara Literacy", program_type: "project", pillar_id: ed.pillar_id,
    description: "Reading program", province_id: prov.province_id, location_name: "Honiara",
    latitude: -9.43, longitude: 160.0, program_status: "active",
  }).returning("program_id");
  const by = (table, col, name, idCol) => ctx.db(table).where({ [col]: name }).first(idCol).then((r) => r[idCol]);
  ids = {
    program: prog.program_id,
    served: await by("entry_type", "type_name", "People served", "entry_type_id"),
    peopleServed: await by("metric_type", "metric_name", "people_served", "metric_type_id"),
    pending: await by("review_status", "status_name", "Pending", "review_status_id"),
    approved: await by("review_status", "status_name", "Approved", "review_status_id"),
  };
});

test.after(async () => {
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
});

async function signInViewer() {
  const agent = request.agent(ctx.app);
  const loginPage = await agent.get("/login");
  await agent.post("/login").type("form").send({
    _csrf: extractToken(loginPage.text),
    email: staffCreds.email,
    password: staffCreds.password,
  });
  const mfaPage = await agent.get("/mfa/verify");
  ctx.clock.t += 31000;
  const code = generateSync({ secret: staffCreds.secret, epoch: ctx.clock.t / 1000 });
  const done = await agent.post("/mfa/verify").type("form").send({ _csrf: extractToken(mfaPage.text), code });
  assert.equal(done.status, 303);
  return agent;
}

test("W-08 / P-02: cookie notice and accessibility page", async () => {
  const agent = request.agent(ctx.app);
  const home1 = await agent.get("/");
  assert.equal(home1.status, 200);
  assert.match(home1.text, /Cookie notice/);
  const [header] = home1.text.split("</header>", 1);
  assert.ok(header.includes('<a href="/contact">Contact</a>'));
  assert.match(home1.text, /\/assets\/nusa-tupe-sunrise\.jpg/);

  const ack = await agent.post("/preferences/cookie-notice").type("form").send({ next: "/about" });
  assert.equal(ack.status, 303);
  assert.equal(ack.headers.location, "/about");

  const home2 = await agent.get("/");
  assert.doesNotMatch(home2.text, /Cookie notice/);
  assert.match(home2.text, /\/assets\/nusa-tupe-sunrise\.jpg/);
  assert.doesNotMatch(home2.text, /Data saver/);

  const gone = await agent.post("/preferences/data-saver").type("form").send({ mode: "on" });
  assert.equal(gone.status, 404);

  const a11y = await agent.get("/accessibility");
  assert.equal(a11y.status, 200);
  assert.match(a11y.text, /WCAG 2\.2/);
});

test("W-02 / P-05: public home shows ONLY approved metrics with as-of date; staff dashboard sees all counts", async () => {
  const [pendingEntry] = await ctx.db("field_entry").insert({
    client_uuid: crypto.randomUUID(), program_id: ids.program, entry_type_id: ids.served,
    entry_date: "2026-12-01", location_source: "program", gps_error: "timeout",
    recorded_by_user_id: staffCreds.userId, review_status_id: ids.pending,
    device_created_at: new Date("2026-12-01T10:00:00Z"),
  }).returning("entry_id");
  await ctx.db("entry_metric").insert({ entry_id: pendingEntry.entry_id, metric_type_id: ids.peopleServed, metric_value: 999 });

  const beforeApprove = await request(ctx.app).get("/");
  assert.doesNotMatch(beforeApprove.text, /999/);
  assert.match(beforeApprove.text, /Awaiting first approved field report/);

  const [approvedEntry] = await ctx.db("field_entry").insert({
    client_uuid: crypto.randomUUID(), program_id: ids.program, entry_type_id: ids.served,
    entry_date: "2026-12-02", location_source: "program", gps_error: "timeout",
    recorded_by_user_id: staffCreds.userId, review_status_id: ids.approved,
    reviewed_by_user_id: staffCreds.userId, reviewed_at: new Date("2026-12-02T12:00:00Z"),
    device_created_at: new Date("2026-12-02T10:00:00Z"),
  }).returning("entry_id");
  await ctx.db("entry_metric").insert({ entry_id: approvedEntry.entry_id, metric_type_id: ids.peopleServed, metric_value: 42 });

  const afterApprove = await request(ctx.app).get("/");
  assert.match(afterApprove.text, /42/);
  assert.match(afterApprove.text, /As of 2026-12-02/);
  assert.doesNotMatch(afterApprove.text, /999/);

  const staff = await signInViewer();
  // Home is a to-do list now; the approved numbers live on Program results.
  const dash = await staff.get("/admin");
  assert.equal(dash.status, 200);
  assert.match(dash.text, /Needs your attention/);

  const reports = await staff.get("/admin/reports");
  assert.equal(reports.status, 200);
  assert.match(reports.text, /Program results/);
  assert.match(reports.text, /42/);
  assert.match(reports.text, /Results by pillar/);
  assert.match(reports.text, /Education/);
});

test("W-03: public contacts, About details and published partners", async () => {
  const emptyContact = await request(ctx.app).get("/contact");
  assert.equal(emptyContact.status, 200);
  assert.ok(emptyContact.text.includes('<a href="/contact" aria-current="page">Contact</a>'));
  assert.match(emptyContact.text, /Named contact details are pending confirmation/);
  assert.ok(emptyContact.text.includes("mailto:solomonriseandcare@gmail.com"));
  const orgType = await ctx.db("org_type").first("org_type_id");
  await ctx.db("organization").insert([
    { org_name: "Public Example Partner", org_type_id: orgType.org_type_id, is_public_partner: true },
    { org_name: "Private Example Organization", org_type_id: orgType.org_type_id, is_public_partner: false },
  ]);
  await ctx.db("team_member").insert([
    {
      first_name: "Grace", last_name: "Talo", role_title: "Country Director",
      member_group: "leadership", bio: "Leads local operations.",
      is_public_contact: true, contact_topics: "Partnerships", public_email: "grace@srca.example", sort_order: 1,
      photo_path: "/assets/home.webp",
    },
    {
      first_name: "Hidden", last_name: "Staff", role_title: "Analyst",
      member_group: "staff", bio: "Internal", is_public_contact: false, sort_order: 2,
    },
  ]);

  const contact = await request(ctx.app).get("/contact");
  assert.equal(contact.status, 200);
  assert.match(contact.text, /Grace Talo/);
  assert.doesNotMatch(contact.text, /Named contact details are pending confirmation/);
  assert.match(contact.text, /grace@srca\.example/);
  assert.doesNotMatch(contact.text, /Hidden Staff/);
  assert.ok(contact.text.includes('class="contact-portrait" src="/assets/home.webp"'));
  assert.ok(contact.text.includes('href="/inquire?type=other&amp;from=/contact"'));

  const about = await request(ctx.app).get("/about");
  assert.equal(about.status, 200);
  assert.match(about.text, /Grace Talo/);
  assert.match(about.text, /CT 134 of 2026/);
  assert.match(about.text, /Corey and Janis Lindley/);
  assert.ok(about.text.includes('src="/assets/about-founders.webp"'));
  const portrait = await request(ctx.app).get("/assets/about-founders.webp");
  assert.equal(portrait.status, 200);
  assert.equal(portrait.headers["content-type"], "image/webp");
  assert.match(about.text, /Board of directors/);
  // The board has no rows here, so it says profiles are coming; nothing is labelled as a sample.
  assert.match(about.text, /Profiles will be added once the association confirms the current roster/);
  assert.doesNotMatch(about.text, /Sample profile|Fictional names/);
  assert.match(about.text, /Public Example Partner/);
  assert.doesNotMatch(about.text, /Private Example Organization|Hidden Staff/);
});
