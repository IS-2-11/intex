// E-01: outbox email, staff replies, security notices. Real PostgreSQL 18, a fake mail transport
// (no real email is ever sent), and only example.com / example.org addresses.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { generateSync } = require("otplib");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp, extractToken } = require("./helpers/app");
const { createPasswords } = require("../src/services/passwords");
const { createMailer } = require("../src/services/mailer");
const { saveInquiry, getFormLookups } = require("../src/services/inquiries");
const { maskAddress, cleanHeader, safeFirstName, createSesTransport, createSmtpTransport, createLogTransport, createTransport } = require("../src/services/email");
const templates = require("../src/services/emailTemplates");
const { loadConfig } = require("../src/config");

const PW = "correct horse battery staple";
const EMAIL_CFG = { enabled: true, useSes: false, from: "no-reply@example.com", replyTo: "team@example.org", staffAlertEmail: "alerts@example.org", region: "us-east-2", baseUrl: "https://site.example.org" };
const BIG = { loginRateLimit: { max: 1000, windowMs: 1000 }, loginAccountRateLimit: { max: 1000, windowMs: 1000 }, inquiryRateLimit: { max: 1000, windowMs: 3600000 } };

// Fake transport: records messages; `behaviour` can delay or throw.
const fake = {
  sent: [],
  behaviour: null,
  async send(m) {
    if (this.behaviour) await this.behaviour(m);
    this.sent.push(m);
    return { messageId: "fake" };
  },
};

let testDb, ctx, ids, lookups;
const secrets = {};
let n = 0;
const uniq = (p) => `${p}${++n}@example.test`;
const realKick = {};

test.before(async () => {
  testDb = await startTestDatabase();
  ctx = makeTestApp(testDb.env, { bcryptCost: 4, email: EMAIL_CFG, ...BIG }, { transport: fake });
  realKick.fn = ctx.app.locals.mailer.kick;
  lookups = await getFormLookups(ctx.db);
  const by = (list, name) => list.find((x) => x.name === name).id;
  ids = { donor: by(lookups.inquiryTypes, "Donor"), education: by(lookups.pillars, "Education"), funding: by(lookups.supportTypes, "Funding"), us: by(lookups.countries, "United States") };
});
test.after(async () => {
  await ctx?.app.locals.mailer.idle();
  ctx?.app.locals.sessionStore.close();
  await ctx?.db.destroy();
  await testDb?.stop();
});
test.beforeEach(() => {
  fake.sent.length = 0;
  fake.behaviour = null;
  ctx.app.locals.mailer.kick = realKick.fn;
});

const hold = () => { ctx.app.locals.mailer.kick = () => {}; }; // keep rows 'queued' so tests can inspect them
const mailer = () => ctx.app.locals.mailer;
const rowsFor = (inquiryId) => ctx.db("email_log as e").join("email_type as t", "t.email_type_id", "e.email_type_id").where("e.inquiry_id", inquiryId).select("e.email_id", "t.type_name", "e.to_address", "e.delivery_status", "e.sent_at").orderBy("e.email_id");

function body(token, extra = {}) {
  return { _csrf: token, inquiry_type: String(ids.donor), first_name: "Pat", last_name: "Example", email: uniq("pat"), organization: "Example Foundation", job_title: "Officer", country: String(ids.us), pillar: [String(ids.education)], support: [String(ids.funding)], message: "We would like to help.", consent: "on", ...extra };
}
async function submit(extra = {}) {
  const agent = request.agent(ctx.app);
  const token = extractToken((await agent.get("/inquire")).text);
  ctx.clock.t += 10000;
  const payload = body(token, extra);
  const res = await agent.post("/inquire").type("form").send(payload);
  const row = await ctx.db("inquiry as i").join("contact as c", "c.contact_id", "i.contact_id").whereRaw("lower(c.email) = ?", [payload.email.toLowerCase()]).orderBy("i.inquiry_id", "desc").first("i.inquiry_id");
  return { res, inquiryId: row?.inquiry_id, email: payload.email };
}

// ---------- helpers for staff ----------
async function addUser(role) {
  const email = uniq(role);
  const roleRow = await ctx.db("role").where({ role_name: role }).first();
  const [row] = await ctx.db("staff_user").insert({ email, first_name: "Test", last_name: role, role_id: roleRow.role_id, password_hash: await createPasswords({ cost: 4 }).hash(PW) }).returning("user_id");
  return { email, userId: row.user_id };
}
const code = (secret) => generateSync({ secret, epoch: ctx.clock.t / 1000 });
async function signIn(email) {
  const agent = request.agent(ctx.app);
  const login = await agent.get("/login");
  const res = await agent.post("/login").type("form").send({ _csrf: extractToken(login.text), email, password: PW });
  assert.equal(res.headers.location, "/mfa/setup");
  const page = await agent.get("/mfa/setup");
  secrets[email] = page.text.match(/class="secret">([A-Z2-7 ]+)</)[1].replace(/ /g, "");
  const done = await agent.post("/mfa/setup").type("form").send({ _csrf: extractToken(page.text), code: code(secrets[email]) });
  assert.equal(done.status, 303);
  return agent;
}
async function staffAgent(role) {
  const u = await addUser(role);
  return { ...u, agent: await signIn(u.email) };
}

// ---------- pure helpers ----------
test("maskAddress hides the name; cleanHeader removes line breaks; safeFirstName keeps letters only", () => {
  assert.equal(maskAddress("alice@example.com"), "a***@example.com");
  assert.equal(maskAddress("nonsense"), "***");
  assert.equal(cleanHeader("Hi\r\nBcc: evil@example.com\nX: y"), "Hi Bcc: evil@example.com X: y");
  assert.ok(!/[\r\n]/.test(cleanHeader("a\r\nb c")));
  assert.equal(safeFirstName("  Maria-José <b>http://x.example</b> 123 "), "Maria-José bhttpxexamplebb".replace("bhttpxexamplebb", "bhttpxexampleb"));
  assert.equal(safeFirstName("x".repeat(100)).length, 40);
});

test("config: email settings are read, invalid addresses are rejected, production with email on needs From and Reply-To", () => {
  const c = loadConfig({ NODE_ENV: "test", EMAIL_ENABLED: "true", EMAIL_FROM: "no-reply@example.com", STAFF_ALERT_EMAIL: "a@example.org" });
  assert.equal(c.email.enabled, true);
  assert.equal(c.email.useSes, false, "log transport outside production");
  assert.throws(() => loadConfig({ NODE_ENV: "test", EMAIL_FROM: "not an address" }), /EMAIL_FROM must be/);
  const prod = { NODE_ENV: "production", DB_HOST: "h", DB_PORT: "5432", DB_NAME: "d", DB_USER: "u", DB_PASSWORD: "p", DB_SSL: "true", SESSION_SECRET: "x".repeat(40) };
  assert.throws(() => loadConfig({ ...prod, EMAIL_ENABLED: "true" }), /EMAIL_FROM is required/);
  const ok = loadConfig({ ...prod, EMAIL_ENABLED: "true", EMAIL_FROM: "no-reply@example.com", EMAIL_REPLY_TO: "team@example.org" });
  assert.equal(ok.email.useSes, true);
  assert.equal(ok.email.useSmtp, false);

  const smtpOk = loadConfig({ ...prod, EMAIL_ENABLED: "true", EMAIL_FROM: "no-reply@example.com", EMAIL_REPLY_TO: "team@example.org", SMTP_USER: "solomonrisecare@gmail.com", SMTP_PASS: "abcd efgh ijkl mnop" });
  assert.equal(smtpOk.email.useSmtp, true);
  assert.equal(smtpOk.email.useSes, false);
  assert.equal(smtpOk.email.smtp.host, "smtp.gmail.com");
  assert.equal(smtpOk.email.smtp.port, 465);
  assert.equal(smtpOk.email.smtp.secure, true);
  assert.equal(smtpOk.email.smtp.from, "Solomon Rise & Care Association <solomonrisecare@gmail.com>");
  assert.throws(() => loadConfig({ ...prod, SMTP_USER: "solomonrisecare@gmail.com" }), /SMTP_USER and SMTP_PASS/);
  assert.throws(() => loadConfig({ ...prod, SMTP_PASS: "secret-app-pw" }), /SMTP_USER and SMTP_PASS/);
});

test("SES adapter sends Simple content with Reply-To, feedback address and a one-line subject", async () => {
  const calls = [];
  const t = createSesTransport({ region: "us-east-2", from: "no-reply@example.com", feedbackAddress: "alerts@example.org", client: { send: async (cmd) => (calls.push(cmd.input), { MessageId: "m1" }) } });
  const r = await t.send({ to: "a@example.org", subject: "Hello\r\nBcc: x@example.org", text: "t", html: "<p>h</p>", replyTo: "team@example.org" });
  assert.equal(r.messageId, "m1");
  const i = calls[0];
  assert.equal(i.FromEmailAddress, "no-reply@example.com");
  assert.deepEqual(i.ReplyToAddresses, ["team@example.org"]);
  assert.equal(i.FeedbackForwardingEmailAddress, "alerts@example.org");
  assert.deepEqual(i.Destination.ToAddresses, ["a@example.org"]);
  assert.ok(!/[\r\n]/.test(i.Content.Simple.Subject.Data));
  assert.equal(i.Content.Simple.Body.Text.Data, "t");
  assert.equal(i.Content.Simple.Body.Html.Data, "<p>h</p>");
});

test("SMTP adapter sends via injected transporter with cleaned headers; createTransport chooses smtp over ses", async () => {
  const sent = [];
  const smtp = createSmtpTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    user: "solomonrisecare@gmail.com",
    pass: "app-pass",
    from: "Solomon Rise & Care Association <solomonrisecare@gmail.com>",
    transporter: { sendMail: async (msg) => (sent.push(msg), { messageId: "smtp-1" }) },
  });
  const res = await smtp.send({ to: "judge@example.org", subject: "Reply\r\nInject: bad", text: "hi", html: "<p>hi</p>", replyTo: "team@example.org" });
  assert.equal(res.messageId, "smtp-1");
  assert.equal(sent[0].from, "Solomon Rise & Care Association <solomonrisecare@gmail.com>");
  assert.equal(sent[0].to, "judge@example.org");
  assert.equal(sent[0].replyTo, "team@example.org");
  assert.ok(!/[\r\n]/.test(sent[0].subject));

  assert.equal(createTransport({ isTest: true, email: { useSmtp: true, useSes: false, smtp: { host: "h", port: 465, secure: true, user: "u", pass: "p", from: "f" } } }).name, "smtp");
  assert.equal(createTransport({ isTest: true, email: { useSmtp: false, useSes: true, region: "us-east-2", from: "f", staffAlertEmail: "s" } }).name, "ses");
  assert.equal(createTransport({ isTest: true, email: { useSmtp: false, useSes: false } }).name, "log");
});

// ---------- outbox ----------
test("a saved inquiry queues an owner notification and an auto-reply in the same transaction; spam queues nothing", async () => {
  hold();
  const { res, inquiryId, email } = await submit();
  assert.equal(res.status, 303);
  const rows = await rowsFor(inquiryId);
  assert.deepEqual(rows.map((r) => [r.type_name, r.to_address, r.delivery_status]).sort(), [["Auto-reply", email, "queued"], ["Owner notification", "alerts@example.org", "queued"]]);

  const spam = await submit({ hp_website: "http://spam.example" });
  assert.equal(spam.res.status, 303, "spam looks identical to the visitor");
  assert.equal((await rowsFor(spam.inquiryId)).length, 0);

  // Atomic: if queueing fails, the inquiry is not saved either.
  const before = Number((await ctx.db("inquiry").count({ n: "*" }).first()).n);
  const values = { inquiryTypeId: ids.donor, firstName: "A", lastName: "B", email: uniq("atomic"), individual: true, organization: "", jobTitle: "", countryId: ids.us, stateRegion: "", pillarIds: [ids.education], supportTypeIds: [ids.funding], givingRangeId: null, universityProgram: "", message: "m", newsletter: false };
  await assert.rejects(saveInquiry(ctx.db, { values, typeName: "Donor", sourcePage: "direct", isSpam: false, mailer: { enqueueInquiryEmails: async () => { throw new Error("boom"); } } }), /boom/);
  assert.equal(Number((await ctx.db("inquiry").count({ n: "*" }).first()).n), before);
});

test("no owner notification when STAFF_ALERT_EMAIL is unset", async () => {
  const m = createMailer({ db: ctx.db, config: { ...ctx.config, email: { ...EMAIL_CFG, staffAlertEmail: "" } }, transport: fake });
  const values = { inquiryTypeId: ids.donor, firstName: "A", lastName: "B", email: uniq("noalert"), individual: true, organization: "", jobTitle: "", countryId: ids.us, stateRegion: "", pillarIds: [ids.education], supportTypeIds: [ids.funding], givingRangeId: null, universityProgram: "", message: "m", newsletter: false };
  const { inquiryId } = await saveInquiry(ctx.db, { values, typeName: "Donor", sourcePage: "direct", isSpam: false, mailer: m });
  assert.deepEqual((await rowsFor(inquiryId)).map((r) => r.type_name), ["Auto-reply"]);
});

test("the form succeeds even when the transport throws; the row stays queued for a retry", async () => {
  fake.behaviour = async () => { throw Object.assign(new Error("network down"), { name: "TimeoutError" }); };
  const { res, inquiryId } = await submit();
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, "/inquire/thanks");
  await mailer().idle();
  const rows = await rowsFor(inquiryId);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.delivery_status === "queued"), "temporary errors are retried later, not lost");
});

test("sender marks rows sent, failed (permanent error), skipped (sandbox rejection, or email disabled)", async () => {
  hold();
  const mk = (cfgEmail) => createMailer({ db: ctx.db, config: { ...ctx.config, email: cfgEmail }, transport: fake, logger: { error() {} } });
  const a = await submit(), b = await submit(), c = await submit(), d = await submit();
  // Send only this test's rows: park everything else by processing in a known order is not possible,
  // so drain older rows first, then look at the four we made.
  await mk(EMAIL_CFG).processQueue();
  assert.ok((await rowsFor(a.inquiryId)).every((r) => r.delivery_status === "sent" && r.sent_at));
  const aAddresses = fake.sent.map((m) => m.to);
  assert.ok(aAddresses.includes(a.email));

  // failed: a permanent SES error
  fake.behaviour = async () => { throw Object.assign(new Error("bad"), { name: "BadRequestException" }); };
  const e = await submit(); await mk(EMAIL_CFG).processQueue();
  assert.ok((await rowsFor(e.inquiryId)).every((r) => r.delivery_status === "failed" && !r.sent_at));

  // skipped: SES sandbox, recipient not verified
  fake.behaviour = async () => { throw Object.assign(new Error("Email address is not verified. The following identities failed the check"), { name: "MessageRejected" }); };
  const f = await submit(); await mk(EMAIL_CFG).processQueue();
  assert.ok((await rowsFor(f.inquiryId)).every((r) => r.delivery_status === "skipped"));

  // skipped: email disabled (transport is not called)
  fake.behaviour = null; fake.sent.length = 0;
  const g = await submit(); await mk({ ...EMAIL_CFG, enabled: false }).processQueue();
  assert.ok((await rowsFor(g.inquiryId)).every((r) => r.delivery_status === "skipped"));
  assert.equal(fake.sent.length, 0);
  void b; void c; void d;
});

test("a temporary error is retried; after 5 attempts the row becomes failed", async () => {
  hold();
  let t = Date.now();
  const m = createMailer({ db: ctx.db, config: { ...ctx.config, email: EMAIL_CFG }, transport: fake, now: () => t, logger: { error() {} } });
  await m.processQueue(); // drain others
  fake.behaviour = async () => { throw Object.assign(new Error("slow"), { name: "ThrottlingException" }); };
  const { inquiryId } = await submit({ hp_website: "" });
  for (let i = 0; i < 5; i++) {
    await m.processQueue();
    t += 10 * 60 * 1000; // past any backoff
  }
  assert.ok((await rowsFor(inquiryId)).every((r) => r.delivery_status === "failed"));
});

test("two senders at once never send the same row twice (FOR UPDATE SKIP LOCKED)", async () => {
  hold();
  const quiet = createMailer({ db: ctx.db, config: { ...ctx.config, email: EMAIL_CFG }, transport: fake, logger: { error() {} } });
  await quiet.processQueue();
  fake.sent.length = 0;
  const made = [];
  for (let i = 0; i < 4; i++) made.push(await submit());
  fake.behaviour = () => new Promise((r) => setTimeout(r, 60));
  const m1 = createMailer({ db: ctx.db, config: { ...ctx.config, email: EMAIL_CFG }, transport: fake });
  const m2 = createMailer({ db: ctx.db, config: { ...ctx.config, email: EMAIL_CFG }, transport: fake });
  const [h1, h2] = await Promise.all([m1.processQueue(), m2.processQueue()]);
  assert.equal(h1 + h2, 8, "4 inquiries x 2 emails handled exactly once between the two");
  assert.equal(fake.sent.length, 8);
  assert.ok(h1 > 0 && h2 > 0, "both senders did some of the work");
});

// ---------- content ----------
test("auto-reply never contains the submitter's message or free text, only a sanitised first name", async () => {
  hold();
  const evil = "BUY CHEAP PILLS at http://spam.example/win and call 555-0100";
  const { inquiryId } = await submit({ message: evil, first_name: "Pat <b>Evil</b> http://x.example", last_name: "Zed", organization: "Spam Corp Ltd" });
  await mailer().processQueue();
  const reply = fake.sent.find((m) => /We received your message/.test(m.subject) && m.text.includes("Pat"));
  assert.ok(reply);
  for (const part of [reply.text, reply.html, reply.subject]) {
    assert.ok(!part.includes("PILLS"), "message text is not echoed");
    assert.ok(!part.includes("spam.example"));
    assert.ok(!part.includes("Spam Corp"), "organization is not echoed");
    assert.ok(!part.includes("<b>Evil"), "no markup from the form");
  }
  assert.match(reply.text, /^Hello Pat/);
  assert.match(reply.text, /https:\/\/site\.example\.org\/privacy/);
  assert.equal(reply.replyTo, "team@example.org");
  // The owner notification links to the admin page and leaves the message out.
  const owner = fake.sent.find((m) => /^New Donor enquiry/.test(m.subject));
  assert.ok(owner);
  assert.ok(owner.text.includes(`https://site.example.org/admin/inquiries/${inquiryId}`));
  assert.ok(!owner.text.includes("PILLS") && !owner.html.includes("PILLS"));
});

test("HTML is escaped in templates and subjects stay on one line", () => {
  const o = templates.ownerNotification({ typeName: "Donor", firstName: "<script>x</script>", lastName: "A\r\nBcc: z@example.org", organization: "A & B", country: "X", inquiryId: 1, baseUrl: "https://s.example.org" });
  assert.ok(!o.html.includes("<script>"));
  assert.ok(o.html.includes("&lt;script&gt;"));
  assert.ok(!/[\r\n]/.test(o.subject));
  const r = templates.staffReply({ subject: "Hi\r\nBcc: z@example.org", body: "<img src=x onerror=1>\nline2", senderFirstName: "Lee" });
  assert.ok(!/[\r\n]/.test(r.subject));
  assert.ok(!r.html.includes("<img"));
});

// ---------- admin CRM ----------
test("inquiries list and detail: viewer can read but not reply or change status; field is blocked; anonymous is sent to sign in", async () => {
  const { inquiryId } = await submit({ message: "Hello from a test" });
  const viewer = await staffAgent("viewer");
  const list = await viewer.agent.get("/admin/inquiries");
  assert.equal(list.status, 200);
  assert.match(list.text, new RegExp(`/admin/inquiries/${inquiryId}`));
  const detail = await viewer.agent.get(`/admin/inquiries/${inquiryId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.text, /Hello from a test/);
  assert.match(detail.text, /Email history/);
  assert.ok(!/Send a reply/.test(detail.text), "viewer sees no reply form");
  const token = extractToken(detail.text) || extractToken((await viewer.agent.get("/admin")).text);
  void token;
  const staffToken = extractToken((await viewer.agent.get("/account/password")).text);
  assert.equal((await viewer.agent.post(`/admin/inquiries/${inquiryId}/reply`).type("form").send({ _csrf: staffToken, subject: "s", body: "b" })).status, 403);
  assert.equal((await viewer.agent.post(`/admin/inquiries/${inquiryId}/status`).type("form").send({ _csrf: staffToken, status_id: "2" })).status, 403);

  const field = await staffAgent("field");
  assert.equal((await field.agent.get("/admin/inquiries")).status, 403);
  assert.equal((await field.agent.get(`/admin/inquiries/${inquiryId}`)).status, 403);

  const anon = await request(ctx.app).get("/admin/inquiries");
  assert.equal(anon.status, 303);
  assert.match(anon.headers.location, /^\/login/);
  assert.equal((await viewer.agent.get("/admin/inquiries/999999")).status, 404);
  assert.equal((await viewer.agent.get("/admin/inquiries/abc")).status, 404);
});

test("list is newest first, filters by status, hides spam and paginates", async () => {
  hold();
  const first = await submit(), second = await submit(), spam = await submit({ hp_website: "x" });
  const viewer = await staffAgent("viewer");
  const html = (await viewer.agent.get("/admin/inquiries")).text;
  assert.ok(html.indexOf(`/admin/inquiries/${second.inquiryId}"`) < html.indexOf(`/admin/inquiries/${first.inquiryId}"`), "newest first");
  assert.ok(!html.includes(`/admin/inquiries/${spam.inquiryId}"`), "spam hidden by default");
  assert.ok((await viewer.agent.get("/admin/inquiries?status=spam")).text.includes(`/admin/inquiries/${spam.inquiryId}"`));
  const closed = await ctx.db("crm_status").where({ status_name: "Closed" }).first();
  assert.ok(!(await viewer.agent.get(`/admin/inquiries?status=${closed.status_id}`)).text.includes(`/admin/inquiries/${second.inquiryId}"`));
  assert.equal((await viewer.agent.get("/admin/inquiries?page=9999")).status, 200);
});

test("signed-in staff can use the public donor inquiry form and sign out", async () => {
  hold();
  const { agent } = await staffAgent("viewer");
  const tokenFor = (html, action) => extractToken(html.split(`action="${action}"`)[1]?.split("</form>")[0] || "");
  const form = await agent.get("/inquire?type=donor");
  assert.equal(form.status, 200);
  const inquiryToken = tokenFor(form.text, "/inquire");
  const logoutToken = tokenFor(form.text, "/logout");
  assert.ok(inquiryToken && logoutToken);
  assert.notEqual(inquiryToken, logoutToken);

  ctx.clock.t += 10000;
  const invalid = await agent.post("/inquire").type("form").send(body(inquiryToken, { message: "" }));
  assert.equal(invalid.status, 422);
  assert.equal(tokenFor(invalid.text, "/inquire"), inquiryToken);
  const saved = await agent.post("/inquire").type("form").send(body(inquiryToken));
  assert.equal(saved.status, 303);
  assert.equal(saved.headers.location, "/inquire/thanks");
  const signedOut = await agent.post("/logout").type("form").send({ _csrf: logoutToken });
  assert.equal(signedOut.status, 303);
});

test("Home and Inquiries count inquiries and first replies without counting spam", async () => {
  hold();
  const viewer = await staffAgent("viewer");
  const readCounts = async () => {
    // Home to-do row for "awaiting a first reply"; the total is the Inquiries list count.
    const overview = await viewer.agent.get("/admin");
    assert.equal(overview.status, 200);
    const awaiting = overview.text.match(/todo__count">([\d,]+)<\/span>\s*<span class="todo__text">awaiting a first reply/);
    const total = (await viewer.agent.get("/admin/inquiries")).text.match(/<p>([\d,]+) inquir(?:y|ies), newest first/);
    assert.ok(total && awaiting);
    return [Number(total[1].replace(/,/g, "")), Number(awaiting[1].replace(/,/g, ""))];
  };
  const [totalBefore, awaitingBefore] = await readCounts();
  await submit();
  const replied = await submit();
  await submit({ hp_website: "spam.example" });
  await ctx.db("inquiry").where({ inquiry_id: replied.inquiryId }).update({ first_response_at: new Date() });
  assert.deepEqual(await readCounts(), [totalBefore + 2, awaitingBefore + 1]);
});

test("editor changes CRM status (audited) and sends a reply: queued as 'Staff reply', sent, stored as a note, audited without the body", async () => {
  hold();
  const { inquiryId, email } = await submit();
  const editor = await staffAgent("editor");
  const page = await editor.agent.get(`/admin/inquiries/${inquiryId}`);
  const _csrf = extractToken(page.text);
  assert.match(page.text, /Send a reply/);

  const contacted = await ctx.db("crm_status").where({ status_name: "Contacted" }).first();
  const st = await editor.agent.post(`/admin/inquiries/${inquiryId}/status`).type("form").send({ _csrf, status_id: String(contacted.status_id) });
  assert.equal(st.status, 200);
  assert.match(st.text, /Status updated/);
  const audited = await ctx.db("audit_log").where({ table_name: "contact" }).whereRaw("details->>'event' = 'crm_status_changed'").orderBy("audit_id", "desc").first();
  assert.equal(audited.user_id, editor.userId);
  assert.equal(audited.details.to, "Contacted");
  assert.equal((await editor.agent.post(`/admin/inquiries/${inquiryId}/status`).type("form").send({ _csrf, status_id: "99999" })).status, 422);

  // validation and CSRF
  assert.equal((await editor.agent.post(`/admin/inquiries/${inquiryId}/reply`).type("form").send({ _csrf, subject: "", body: "x" })).status, 422);
  assert.equal((await editor.agent.post(`/admin/inquiries/${inquiryId}/reply`).type("form").send({ subject: "s", body: "b" })).status, 403);

  const SECRET_BODY = "Thank you for reaching out, we would love to talk. <b>bold</b>";
  const res = await editor.agent.post(`/admin/inquiries/${inquiryId}/reply`).type("form").send({ _csrf, subject: "Re: your enquiry\r\nBcc: evil@example.org", body: SECRET_BODY });
  assert.equal(res.status, 200);
  assert.match(res.text, /Reply queued/);
  const staffRows = (await rowsFor(inquiryId)).filter((r) => r.type_name === "Staff reply");
  assert.equal(staffRows.length, 1);
  assert.equal(staffRows[0].delivery_status, "queued");
  assert.equal(staffRows[0].to_address, email);

  await mailer().processQueue();
  assert.equal((await rowsFor(inquiryId)).find((r) => r.type_name === "Staff reply").delivery_status, "sent");
  const msg = fake.sent.find((m) => m.to === email && m.text.includes("we would love to talk"));
  assert.ok(msg);
  assert.ok(!/[\r\n]/.test(msg.subject), "CR/LF stripped from the subject");
  assert.equal(msg.replyTo, "team@example.org");
  assert.ok(msg.html.includes("&lt;b&gt;bold&lt;/b&gt;"));

  const note = await ctx.db("contact_note").where("note_text", "like", "[Email reply #%").orderBy("note_id", "desc").first();
  assert.ok(note.note_text.includes("we would love to talk"));
  assert.equal(note.author_user_id, editor.userId);
  const log = await ctx.db("audit_log").whereRaw("details->>'event' = 'staff_reply_queued'").orderBy("audit_id", "desc").first();
  assert.equal(Number(log.record_id), inquiryId);
  assert.ok(!JSON.stringify(log.details).includes("love to talk"), "no reply text in the audit log");
  const inq = await ctx.db("inquiry").where({ inquiry_id: inquiryId }).first();
  assert.ok(inq.first_response_at);
  assert.ok((await editor.agent.get(`/admin/inquiries/${inquiryId}`)).text.includes("Staff reply"), "history shows the reply");
});

test("the admin home links to inquiries", async () => {
  const admin = await staffAgent("admin");
  assert.match((await admin.agent.get("/admin")).text, /href="\/admin\/inquiries"/);
});

// ---------- staff security notices ----------
test("changing a password emails the staff member a notice and records it in the audit log (no address)", async () => {
  const u = await staffAgent("editor");
  const page = await u.agent.get("/account/password");
  const res = await u.agent.post("/account/password").type("form").send({ _csrf: extractToken(page.text), current_password: PW, new_password: "a much longer new passphrase 42", confirm_password: "a much longer new passphrase 42" });
  assert.equal(res.status, 200);
  await mailer().idle();
  const msg = fake.sent.find((m) => m.to === u.email && /password was changed/.test(m.text));
  assert.ok(msg, "notice sent");
  assert.match(msg.subject, /Security notice/);
  assert.match(msg.text, /password was changed/);
  const row = await ctx.db("audit_log").whereRaw("details->>'event' = 'security_notice'").where({ record_id: u.userId }).whereRaw("details->>'notice' = 'password_changed'").first();
  assert.equal(row.details.notice, "password_changed");
  assert.equal(row.details.outcome, "sent");
  assert.ok(!JSON.stringify(row.details).includes("@"));
});

test("a failing notice transport never breaks the request; admin MFA reset and password reset also notify", async () => {
  const admin = await staffAgent("admin");
  const target = await addUser("viewer");
  const page = await admin.agent.get("/admin/users");
  const _csrf = extractToken(page.text);
  fake.behaviour = async () => { throw new Error("down"); };
  const bad = await admin.agent.post(`/admin/users/${target.userId}/reset-mfa`).type("form").send({ _csrf });
  assert.equal(bad.status, 200);
  await mailer().idle();
  assert.equal((await ctx.db("audit_log").whereRaw("details->>'event' = 'security_notice'").where({ record_id: target.userId }).first()).details.outcome, "failed");
  fake.behaviour = null;
  assert.equal((await admin.agent.post(`/admin/users/${target.userId}/reset-password`).type("form").send({ _csrf })).status, 200);
  await mailer().idle();
  assert.ok(fake.sent.some((m) => m.to === target.email && /administrator reset your password/.test(m.text)));
});

// ---------- logging ----------
test("nothing logged contains a full address, subject or body", async () => {
  hold();
  const lines = [];
  const logTransport = createLogTransport({ logger: (l) => lines.push(l) });
  const m = createMailer({ db: ctx.db, config: { ...ctx.config, email: EMAIL_CFG }, transport: logTransport, logger: { error: (l) => lines.push(l) } });
  await m.processQueue();
  const { inquiryId } = await submit({ message: "SECRET-MESSAGE-TEXT" });
  await m.processQueue();
  m.notifyStaff((await addUser("viewer")).userId, "password_changed");
  await m.idle();
  // a failing path as well
  const failing = createMailer({ db: ctx.db, config: { ...ctx.config, email: EMAIL_CFG }, transport: { send: async () => { throw Object.assign(new Error("fail for someone@example.com"), { name: "BadRequestException" }); } }, logger: { error: (l) => lines.push(l) } });
  await submit(); await failing.processQueue();
  assert.ok(lines.length > 0);
  for (const l of lines) {
    assert.ok(!/[A-Za-z0-9._-]@/.test(l), `unmasked address in log line: ${l}`);
    assert.ok(!/SECRET-MESSAGE|We received your message|Security notice/.test(l), `content in log line: ${l}`);
  }
  assert.ok(logTransport.sent.length >= 2);
  void inquiryId;
});
