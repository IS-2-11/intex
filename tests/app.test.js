// End-to-end tests of the web app against a REAL PostgreSQL 18 (embedded, throwaway), set up with
// the same roles and scripts as production, and connected as the limited srac_app role.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp, extractToken } = require("./helpers/app");
const { createApp } = require("../app");
const { loadConfig } = require("../src/config");
const { saveInquiry, getFormLookups } = require("../src/services/inquiries");

let testDb;
let ctx; // { app, db, clock }
let ids; // lookup ids

test.before(async () => {
  testDb = await startTestDatabase();
  // The shared app gets a high limit so the many test submissions from one address are not throttled;
  // the rate-limit test below builds its own app with the real limit.
  ctx = makeTestApp(testDb.env, { inquiryRateLimit: { max: 1000, windowMs: 60 * 60 * 1000 } });
  const lookups = await getFormLookups(ctx.db);
  const by = (list, name) => list.find((x) => x.name === name).id;
  ids = {
    donor: by(lookups.inquiryTypes, "Donor"),
    university: by(lookups.inquiryTypes, "University"),
    business: by(lookups.inquiryTypes, "Business"),
    other: by(lookups.inquiryTypes, "Other"),
    education: by(lookups.pillars, "Education"),
    jobs: by(lookups.pillars, "Job creation"),
    funding: by(lookups.supportTypes, "Funding"),
    mentoring: by(lookups.supportTypes, "Mentoring"),
    us: by(lookups.countries, "United States"),
    range: lookups.givingRanges[2].id,
  };
});

test.after(async () => {
  await ctx?.db.destroy();
  await testDb?.stop();
});

// ---- helpers ----
async function openForm(agent, query = "") {
  const res = await agent.get(`/inquire${query}`);
  assert.equal(res.status, 200);
  return { res, token: extractToken(res.text) };
}

function validBody(token, extra = {}) {
  return {
    _csrf: token,
    inquiry_type: String(ids.donor),
    first_name: "Pat",
    last_name: "Example",
    email: "pat@example.com",
    phone: "",
    organization: "Example Foundation",
    job_title: "Program officer",
    country: String(ids.us),
    state_region: "Utah",
    pillar: [String(ids.education), String(ids.jobs)],
    support: [String(ids.funding), String(ids.mentoring)],
    giving_range: String(ids.range),
    message: "We would like to help.",
    consent: "on",
    ...extra,
  };
}

// Opens the form, "waits" 10 seconds like a person would, and submits.
async function submit(appCtx, bodyExtra = {}, { wait = 10000, agent } = {}) {
  const a = agent || request.agent(appCtx.app);
  const { token } = await openForm(a);
  appCtx.clock.t += wait;
  return a.post("/inquire").type("form").send(validBody(token, bodyExtra));
}

const count = async (table, where = {}) => Number((await ctx.db(table).where(where).count({ n: "*" }).first()).n);

// ---- basic pages and security headers ----
test("home page renders with one h1, security headers, and no framework banner", async () => {
  const res = await request(ctx.app).get("/");
  assert.equal(res.status, 200);
  assert.equal((res.text.match(/<h1/g) || []).length, 1);
  assert.match(res.text, /<h1>Solomon Rise &amp; Care Association<\/h1>/);
  assert.match(res.text, /Program photos courtesy of Solomon Rise &amp; Care Association/);
  const csp = res.headers["content-security-policy"];
  assert.match(csp, /default-src 'self'/);
  assert.doesNotMatch(csp, /unsafe-inline/);
  assert.equal(res.headers["x-powered-by"], undefined);
  assert.equal(res.headers["x-content-type-options"], "nosniff");
});

test("about, get involved, path pages, privacy, robots and static assets respond", async () => {
  for (const url of ["/about", "/get-involved", "/get-involved/donors", "/get-involved/universities", "/get-involved/businesses", "/privacy", "/inquire/thanks"]) {
    const res = await request(ctx.app).get(url);
    assert.equal(res.status, 200, url);
    assert.equal((res.text.match(/<h1/g) || []).length, 1, `${url} should have exactly one h1`);
  }
  const robots = await request(ctx.app).get("/robots.txt");
  assert.match(robots.text, /Disallow: \/admin/);
  assert.match(robots.text, /Disallow: \/field/);
  assert.equal((await request(ctx.app).get("/css/site.css")).status, 200);
  assert.equal((await request(ctx.app).get("/assets/home.webp")).status, 200);
});

test("the public project board shows current listings and sends project interest to the CRM", async () => {
  const university = await request(ctx.app).get("/get-involved/universities");
  assert.match(university.text, /href="\/project-board">Browse student projects/);

  const emptyBoard = await request(ctx.app).get("/project-board");
  assert.equal(emptyBoard.status, 200);
  assert.match(emptyBoard.text, /There are no open projects right now/);

  const [{ problem_id }, closedProject] = await ctx.db("open_problem").insert([
    { title: "Reading & learning activities", description: "Prototype an activity kit.", pillar_id: ids.education,
      apply_by: ctx.db.raw("((CURRENT_TIMESTAMP AT TIME ZONE 'Pacific/Guadalcanal')::date)"), funding_amount: 750 },
    { title: "Closed project listing", description: "Closed", status: "closed" },
    { title: "Expired project listing", description: "Expired", apply_by: "2000-01-01" },
    { title: "Future project listing", description: "Scheduled", posted_at: "2100-01-01T00:00:00Z" },
  ]).returning("problem_id");

  const { province_id } = await ctx.db("province").first("province_id");
  const baseProgram = {
    program_type: "project", pillar_id: ids.education, province_id,
    description: "Student project example.", location_name: "Example village",
    latitude: -8.7676, longitude: 160.7034, is_published: true,
  };
  const [ongoing, , , completed, unpublished] = await ctx.db("program").insert([
    { ...baseProgram, program_name: "Ongoing field project", program_status: "active" },
    { ...baseProgram, program_name: "Planned field project", program_status: "planned" },
    { ...baseProgram, program_name: "Early field project", program_status: null },
    { ...baseProgram, program_name: "Completed field project", program_status: "completed" },
    { ...baseProgram, program_name: "Unpublished field project", program_status: "active", is_published: false },
    { ...baseProgram, program_name: "Business field record", program_status: "active", program_type: "business" },
  ]).returning("program_id");

  const board = await request(ctx.app).get("/project-board");
  assert.equal(board.status, 200);
  assert.match(board.text, /Education · Ongoing<\/p>\s*<h3[^>]*>Ongoing field project/);
  assert.match(board.text, /Education · Planned<\/p>\s*<h3[^>]*>Planned field project/);
  assert.match(board.text, /Education · Status pending<\/p>\s*<h3[^>]*>Early field project/);
  // Only the page body: the header's "Our businesses" menu lists published businesses on every page.
  const boardMain = board.text.slice(board.text.indexOf('<main id="main"'));
  assert.doesNotMatch(boardMain, /Completed field project|Unpublished field project|Business field record/);
  assert.match(board.text, /Reading &amp; learning activities/);
  assert.match(board.text, /Funding \(USD\)[\s\S]*?\$750\.00/);
  assert.match(board.text, /<time datetime="\d{4}-\d{2}-\d{2}">/);
  assert.doesNotMatch(board.text, /Closed project listing|Expired project listing|Future project listing/);
  const link = board.text.match(/href="([^"]+)" id="interest-/)[1].replaceAll("&amp;", "&");
  assert.match(link, new RegExp(`project=${problem_id}&from=/project-board`));

  const agent = request.agent(ctx.app);
  const form = await agent.get(link);
  assert.equal(form.status, 200);
  assert.match(form.text, new RegExp(`<option value="${ids.university}" selected>`));
  assert.match(form.text, /Reading &amp; learning activities/);
  assert.match(form.text, /name="from" value="\/project-board"/);
  const closed = await agent.get(`/inquire?type=university&project=${closedProject.problem_id}`);
  assert.doesNotMatch(closed.text, /Closed project listing/);
  assert.equal((await agent.get("/inquire?type=university&project=999999999999999")).status, 200);

  const programLink = `/inquire?type=university&project=program-${ongoing.program_id}&from=/project-board`;
  assert.ok(board.text.includes(programLink.replaceAll("&", "&amp;")));
  const ongoingForm = await agent.get(programLink);
  assert.equal(ongoingForm.status, 200);
  assert.match(ongoingForm.text, /Ongoing field project/);
  for (const { program_id } of [completed, unpublished]) {
    const hiddenForm = await agent.get(`/inquire?type=university&project=program-${program_id}`);
    assert.equal(hiddenForm.status, 200);
    assert.doesNotMatch(hiddenForm.text, /Completed field project|Unpublished field project/);
  }

  const refreshedForm = await agent.get(link);
  const token = extractToken(refreshedForm.text);
  const message = 'I\'m interested in "Reading & learning activities". Our team can help prototype.';
  ctx.clock.t += 10000;
  const submitted = await agent.post("/inquire").type("form").send(validBody(token, {
    inquiry_type: String(ids.university), university_program: "Education", organization: "Example University",
    job_title: "Student", email: "project-student@example.com", message, from: "/project-board",
  }));
  assert.equal(submitted.status, 303);
  const saved = await ctx.db("inquiry").where({ source_page: "/project-board", message })
    .first("inquiry_type_id", "consent_to_contact", "is_spam");
  assert.deepEqual(saved, { inquiry_type_id: ids.university, consent_to_contact: true, is_spam: false });
});

test("privacy policy covers what we collect, why, consent and a contact", async () => {
  const res = await request(ctx.app).get("/privacy");
  for (const word of ["What we collect", "Why we collect it", "Your consent", "Your choices"]) assert.match(res.text, new RegExp(word));
});

// ---- health ----
test("/health/live is 200 and /health/ready is 200 with the database up", async () => {
  const live = await request(ctx.app).get("/health/live");
  assert.equal(live.status, 200);
  assert.deepEqual(live.body, { ok: true });
  const ready = await request(ctx.app).get("/health/ready");
  assert.equal(ready.status, 200);
  assert.deepEqual(ready.body, { ok: true });
});

test("/health/ready is 503 when the database is down, while /health/live stays 200", async () => {
  // Point at a port nobody listens on.
  const broken = makeTestApp({ ...testDb.env, DB_PORT: "1" });
  try {
    const ready = await request(broken.app).get("/health/ready");
    assert.equal(ready.status, 503);
    assert.deepEqual(ready.body, { ok: false });
    assert.equal((await request(broken.app).get("/health/live")).status, 200);
  } finally {
    await broken.db.destroy();
  }
});

test("/health/ready caches its answer for about 5 seconds", async () => {
  let queries = 0;
  const fakeDb = Object.assign(() => {}, { raw: () => ({ timeout: async () => { queries += 1; } }) });
  const clock = { t: 1_000_000 };
  const app = createApp({ config: loadConfig({ NODE_ENV: "test" }), db: fakeDb, now: () => clock.t, logRequests: false });
  await request(app).get("/health/ready");
  await request(app).get("/health/ready");
  await request(app).get("/health/ready");
  assert.equal(queries, 1, "three quick checks should hit the database once");
  clock.t += 5001;
  await request(app).get("/health/ready");
  assert.equal(queries, 2);
});

// ---- error pages ----
test("unknown URLs show the friendly 404 page", async () => {
  const res = await request(ctx.app).get("/no/such/page");
  assert.equal(res.status, 404);
  assert.match(res.text, /Page not found/);
  assert.equal((await request(ctx.app).get("/get-involved/nothing")).status, 404);
});

test("a thrown error shows the 500 page with no stack trace or message in production", async (t) => {
  t.mock.method(console, "error", () => {}); // the server logs it; keep test output clean
  const boom = Object.assign(() => { throw new Error("secret-internal-detail"); }, { raw: () => ({ timeout: async () => {} }) });
  const prodConfig = { ...loadConfig({ NODE_ENV: "test" }), isProduction: true };
  const app = createApp({ config: prodConfig, db: boom, logRequests: false });
  const res = await request(app).get("/inquire"); // this route reads lookups from the "database"
  assert.equal(res.status, 500);
  assert.match(res.text, /Something went wrong/);
  assert.doesNotMatch(res.text, /secret-internal-detail/);
  assert.doesNotMatch(res.text, /\bat .*\.js:\d+/);
});

test("an oversized form body is rejected with 413", async () => {
  const a = request.agent(ctx.app);
  const { token } = await openForm(a);
  const res = await a.post("/inquire").type("form").send({ _csrf: token, message: "x".repeat(100 * 1024) });
  assert.equal(res.status, 413);
});

// ---- the form ----
test("GET /inquire pre-selects the type from ?type= and remembers ?from=", async () => {
  const { res } = await openForm(request.agent(ctx.app), "?type=donor&from=/get-involved/donors");
  assert.match(res.text, new RegExp(`<option value="${ids.donor}" selected>`));
  assert.match(res.text, /name="from" value="\/get-involved\/donors"/);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.match(res.headers["set-cookie"].join(";"), /srca_form=.*HttpOnly.*SameSite=Lax/i);
  // A link to another website is not accepted as the source page.
  const bad = await openForm(request.agent(ctx.app), "?from=//evil.example/x");
  assert.match(bad.res.text, /name="from" value=""/);
});

test("a valid submission saves contact, organization, inquiry and junction rows, then shows the thanks page", async () => {
  const before = await count("inquiry");
  const res = await submit(ctx, { email: "Pat.One@Example.com", from: "/get-involved/donors" });
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, "/inquire/thanks");

  const contact = await ctx.db("contact").whereRaw("lower(email) = ?", ["pat.one@example.com"]).first();
  assert.ok(contact);
  assert.equal(contact.email, "pat.one@example.com", "email is stored lowercase");
  assert.equal(contact.first_name, "Pat");
  assert.equal(contact.state_region, "Utah");
  assert.equal(contact.job_title, "Program officer");
  const status = await ctx.db("crm_status").where("status_id", contact.status_id).first();
  assert.equal(status.status_name, "New");
  const ctype = await ctx.db("contact_type").where("contact_type_id", contact.contact_type_id).first();
  assert.equal(ctype.type_name, "Donor");
  const org = await ctx.db("organization").where("organization_id", contact.organization_id).first();
  assert.equal(org.org_name, "Example Foundation");

  assert.equal(await count("inquiry"), before + 1);
  const inquiry = await ctx.db("inquiry").where("contact_id", contact.contact_id).first();
  assert.equal(inquiry.is_spam, false);
  assert.equal(inquiry.consent_to_contact, true);
  assert.equal(inquiry.source_page, "/get-involved/donors");
  assert.equal(inquiry.giving_range_id, ids.range);
  assert.equal(inquiry.message, "We would like to help.");
  assert.equal(await count("inquiry_pillar", { inquiry_id: inquiry.inquiry_id }), 2);
  assert.equal(await count("inquiry_support_type", { inquiry_id: inquiry.inquiry_id }), 2);

  const thanks = await request(ctx.app).get("/inquire/thanks");
  assert.match(thanks.text, /Thank you/);
});

test("two submissions with the same email in different case attach to ONE contact", async () => {
  await submit(ctx, { email: "casey@example.com", first_name: "Casey", phone: "" });
  await submit(ctx, { email: "CASEY@EXAMPLE.COM", first_name: "Different", phone: "+1 801 555 0100", message: "A second message." });
  await submit(ctx, { email: "Casey@Example.com", phone: "+1 801 555 9999", message: "A third message." });

  const contacts = await ctx.db("contact").whereRaw("lower(email) = 'casey@example.com'");
  assert.equal(contacts.length, 1);
  const c = contacts[0];
  assert.equal(c.first_name, "Casey", "an existing name is never overwritten");
  assert.equal(c.phone, "+1 801 555 0100", "a blank phone is filled in once, then left alone");
  assert.equal(await count("inquiry", { contact_id: c.contact_id }), 3);
});

test("a repeat submitter's newsletter opt-in is recorded once and never switched off by the form", async () => {
  await submit(ctx, { email: "news@example.com", newsletter: "on" });
  const first = await ctx.db("contact").where({ email: "news@example.com" }).first();
  assert.equal(first.newsletter_opt_in, true);
  assert.ok(first.newsletter_opt_in_at);
  await submit(ctx, { email: "news@example.com" }); // second time without ticking the box
  const second = await ctx.db("contact").where({ email: "news@example.com" }).first();
  assert.equal(second.newsletter_opt_in, true);
  assert.equal(second.newsletter_opt_in_at.getTime(), first.newsletter_opt_in_at.getTime());
});

test("an individual needs no organization, and none is saved", async () => {
  const res = await submit(ctx, { email: "solo@example.com", individual: "on", organization: "", job_title: "", inquiry_type: String(ids.other), giving_range: "" });
  assert.equal(res.status, 303);
  const c = await ctx.db("contact").where({ email: "solo@example.com" }).first();
  assert.equal(c.organization_id, null);
  const type = await ctx.db("contact_type").where("contact_type_id", c.contact_type_id).first();
  assert.equal(type.type_name, "Inquirer");
});

test("universities must give a program, and an individual box is refused for them", async () => {
  let res = await submit(ctx, { inquiry_type: String(ids.university), email: "uni@example.com", organization: "Example University", university_program: "" });
  assert.equal(res.status, 422);
  assert.match(res.text, /which program or department/);
  res = await submit(ctx, { inquiry_type: String(ids.university), email: "uni@example.com", individual: "on", university_program: "Public Health" });
  assert.equal(res.status, 422);
  assert.match(res.text, /need an organization name/);
  res = await submit(ctx, { inquiry_type: String(ids.university), email: "uni@example.com", organization: "Example University", job_title: "Professor", university_program: "Public Health", giving_range: String(ids.range) });
  assert.equal(res.status, 303);
  const inquiry = await ctx.db("inquiry").join("contact", "contact.contact_id", "inquiry.contact_id").where("contact.email", "uni@example.com").first();
  assert.equal(inquiry.university_program, "Public Health");
  assert.equal(inquiry.giving_range_id, null, "a giving range is ignored for non-donors");
});

test("missing required fields re-show the form with errors and the answers kept", async () => {
  const before = await count("inquiry");
  const a = request.agent(ctx.app);
  const { token } = await openForm(a);
  ctx.clock.t += 10000;
  const res = await a.post("/inquire").type("form").send({ _csrf: token, first_name: "Kept Name", email: "not-an-email" });
  assert.equal(res.status, 422);
  for (const msg of ["Please choose the option that best describes you", "Please enter your last name", "valid email address", "Please choose your country", "at least one area", "at least one way", "Please write a short message", "only save your inquiry if you agree"]) {
    assert.match(res.text, new RegExp(msg), msg);
  }
  assert.match(res.text, /value="Kept Name"/);
  assert.match(res.text, /value="not-an-email"/);
  assert.equal(await count("inquiry"), before, "nothing was saved");
});

test("unchecked consent is rejected", async () => {
  const before = await count("inquiry");
  const res = await submit(ctx, { email: "noconsent@example.com", consent: undefined });
  assert.equal(res.status, 422);
  assert.match(res.text, /only save your inquiry if you agree/);
  assert.equal(await count("inquiry"), before);
});

test("what the visitor typed is HTML-escaped when the form is shown again", async () => {
  const res = await submit(ctx, { first_name: '"><script>alert(1)</script>', last_name: "", message: "<img src=x onerror=alert(1)>" });
  assert.equal(res.status, 422);
  assert.doesNotMatch(res.text, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(res.text, /<img src=x/);
  assert.match(res.text, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("forged ids for pillars and countries are rejected, not saved", async () => {
  const res = await submit(ctx, { email: "forged@example.com", pillar: ["999999"], country: "999999" });
  assert.equal(res.status, 422);
  assert.match(res.text, /at least one area/);
  assert.match(res.text, /Please choose your country/);
});

// ---- CSRF ----
test("CSRF: a POST with no token, a forged token, or a mismatched cookie is refused (403) and saves nothing", async () => {
  const before = await count("inquiry");
  // No cookie, no token
  let res = await request(ctx.app).post("/inquire").type("form").send(validBody(undefined));
  assert.equal(res.status, 403);
  // Token in the form but not signed by us
  res = await request(ctx.app).post("/inquire").type("form").set("Cookie", "srca_form=1.abc.def").send(validBody("1.abc.def"));
  assert.equal(res.status, 403);
  // Real cookie, but the form field holds a different (still validly signed) token
  const a = request.agent(ctx.app);
  await openForm(a);
  const other = await openForm(request.agent(ctx.app));
  res = await a.post("/inquire").type("form").send(validBody(other.token));
  assert.equal(res.status, 403);
  // Valid cookie, field missing
  const b = request.agent(ctx.app);
  await openForm(b);
  res = await b.post("/inquire").type("form").send(validBody(undefined));
  assert.equal(res.status, 403);
  assert.equal(await count("inquiry"), before);
});

test("CSRF: a token signed with a different server secret is refused", async () => {
  const other = makeTestApp(testDb.env, { sessionSecret: "a-completely-different-secret-value-9999" });
  try {
    const foreign = request.agent(other.app);
    const { token } = await openForm(foreign);
    const cookie = `srca_form=${encodeURIComponent(token)}`;
    const res = await request(ctx.app).post("/inquire").type("form").set("Cookie", cookie).send(validBody(token));
    assert.equal(res.status, 403);
  } finally {
    await other.db.destroy();
  }
});

test("CSRF: a form left open for over 2 hours is re-shown with a fresh token and answers kept", async () => {
  const a = request.agent(ctx.app);
  const { token } = await openForm(a);
  ctx.clock.t += 3 * 60 * 60 * 1000;
  const res = await a.post("/inquire").type("form").send(validBody(token, { first_name: "Slow Sam", email: "slow@example.com" }));
  assert.equal(res.status, 400);
  assert.match(res.text, /open for a long time/);
  assert.match(res.text, /value="Slow Sam"/);
  assert.equal(await count("contact", { email: "slow@example.com" }), 0);
});

// ---- spam ----
test("a filled honeypot is saved with is_spam = true and looks like a normal success", async () => {
  const res = await submit(ctx, { email: "bot@example.com", hp_website: "http://spam.example" });
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, "/inquire/thanks");
  const row = await ctx.db("inquiry").join("contact", "contact.contact_id", "inquiry.contact_id").where("contact.email", "bot@example.com").first();
  assert.equal(row.is_spam, true);
});

test("a form submitted faster than the minimum fill time is saved as spam", async () => {
  const res = await submit(ctx, { email: "fast@example.com" }, { wait: 500 });
  assert.equal(res.status, 303);
  const row = await ctx.db("inquiry").join("contact", "contact.contact_id", "inquiry.contact_id").where("contact.email", "fast@example.com").first();
  assert.equal(row.is_spam, true);
});

test("a message stuffed with links is saved as spam", async () => {
  await submit(ctx, { email: "links@example.com", message: "http://a.example http://b.example http://c.example" });
  const row = await ctx.db("inquiry").join("contact", "contact.contact_id", "inquiry.contact_id").where("contact.email", "links@example.com").first();
  assert.equal(row.is_spam, true);
});

test("rate limit: 5 saved inquiries per address per hour, the 6th gets 429, and it resets after the hour", async () => {
  const limited = makeTestApp(testDb.env);
  try {
    for (let i = 1; i <= 5; i++) {
      const res = await submit(limited, { email: `rate${i}@example.com` });
      assert.equal(res.status, 303, `submission ${i}`);
    }
    const sixth = await submit(limited, { email: "rate6@example.com" });
    assert.equal(sixth.status, 429);
    assert.match(sixth.text, /Too many messages/);
    assert.equal(sixth.headers["retry-after"], "3600");
    assert.equal(await count("contact", { email: "rate6@example.com" }), 0);
    limited.clock.t += 61 * 60 * 1000;
    assert.equal((await submit(limited, { email: "rate7@example.com" })).status, 303);
  } finally {
    await limited.db.destroy();
  }
});

// ---- database behaviour of the save ----
test("saveInquiry is all-or-nothing: a failure part-way leaves no contact or inquiry behind", async () => {
  const lookups = await getFormLookups(ctx.db);
  const values = {
    inquiryTypeId: ids.donor, firstName: "Roll", lastName: "Back", email: "rollback@example.com", phone: "", individual: true,
    organization: "", jobTitle: "", countryId: ids.us, stateRegion: "", pillarIds: [999999], // does not exist -> FK error at the last step
    supportTypeIds: [lookups.supportTypes[0].id], givingRangeId: null, universityProgram: "", message: "x", newsletter: false, consent: true,
  };
  await assert.rejects(saveInquiry(ctx.db, { values, typeName: "Donor", sourcePage: "direct", isSpam: false }), /foreign key|violates/);
  assert.equal(await count("contact", { email: "rollback@example.com" }), 0);
});

test("simultaneous submissions from one new email still create exactly one contact and one organization", async () => {
  const lookups = await getFormLookups(ctx.db);
  const make = (n) => ({
    values: {
      inquiryTypeId: ids.business, firstName: "Race", lastName: "Case", email: "race@example.com", phone: "", individual: false,
      organization: "Race Co", jobTitle: "Owner", countryId: ids.us, stateRegion: "", pillarIds: [lookups.pillars[0].id],
      supportTypeIds: [lookups.supportTypes[0].id], givingRangeId: null, universityProgram: "", message: `msg ${n}`, newsletter: false, consent: true,
    },
    typeName: "Business", sourcePage: "direct", isSpam: false,
  });
  const results = await Promise.all([1, 2, 3, 4].map((n) => saveInquiry(ctx.db, make(n))));
  assert.equal(new Set(results.map((r) => r.contactId)).size, 1);
  assert.equal(await count("contact", { email: "race@example.com" }), 1);
  assert.equal(await count("organization", { org_name: "Race Co" }), 1);
  assert.equal(await count("inquiry", { contact_id: results[0].contactId }), 4);
});

test("the same organization name in another case reuses the organization row", async () => {
  await submit(ctx, { email: "org-a@example.com", organization: "Shared Org Ltd" });
  await submit(ctx, { email: "org-b@example.com", organization: "SHARED ORG LTD" });
  const rows = await ctx.db("organization").whereRaw("lower(org_name) = 'shared org ltd'");
  assert.equal(rows.length, 1);
});
