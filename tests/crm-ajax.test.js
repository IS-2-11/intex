// Tests for the Staff Portal shell separation (admin.css + Staff Portal header) and the
// in-place JSON/AJAX handlers on the CRM inquiry detail page (/admin/inquiries/:id).
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { generateSync, generateSecret } = require("otplib");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp, extractToken } = require("./helpers/app");
const { createPasswords } = require("../src/services/passwords");
const { createMfa } = require("../src/services/mfa");
const { saveInquiry, getFormLookups } = require("../src/services/inquiries");

let testDb, ctx, lookups, editor;

const fakeComplete = async ({ prompt }) => {
  if (prompt.includes("<inquiry_text>") && /Inquiry type/.test(prompt)) {
    return { text: "Hello Pat, thank you for reaching out to us.", tokensIn: 40, tokensOut: 15 };
  }
  return {
    text: JSON.stringify({ type: "Business", pillar: "Job creation", likely_value: "high", spam: false, reason: "Business partner." }),
    tokensIn: 30,
    tokensOut: 10,
  };
};

test.before(async () => {
  testDb = await startTestDatabase();
  const ai = { provider: "bedrock", modelId: "zai.glm-5", dailyCap: 200, region: "us-east-2", timeoutMs: 10000 };
  ctx = makeTestApp(testDb.env, { bcryptCost: 4, ai, inquiryRateLimit: { max: 1000, windowMs: 3600000 } }, { aiProvider: { name: "fake", complete: fakeComplete } });
  const passwords = createPasswords({ cost: 4 });
  const mfa = createMfa({ key: ctx.config.mfaKey, db: ctx.db });
  const role = await ctx.db("role").where({ role_name: "editor" }).first("role_id");
  const secret = generateSecret();
  const [u] = await ctx.db("staff_user").insert({
    email: "crm-ajax-editor@example.test",
    first_name: "Ed",
    last_name: "Staff",
    role_id: role.role_id,
    password_hash: await passwords.hash("a long passphrase 123"),
    mfa_enabled: true,
  }).returning("user_id");
  await ctx.db("staff_user").where({ user_id: u.user_id }).update({ mfa_secret: mfa.encrypt(secret, u.user_id) });
  editor = { userId: u.user_id, email: "crm-ajax-editor@example.test", password: "a long passphrase 123", secret };
  lookups = await getFormLookups(ctx.db);
});

test.after(async () => {
  await ctx?.app.locals.triage?.idle();
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
});

async function signIn() {
  const agent = request.agent(ctx.app);
  const lp = await agent.get("/login");
  await agent.post("/login").type("form").send({ _csrf: extractToken(lp.text), email: editor.email, password: editor.password });
  const mp = await agent.get("/mfa/verify");
  ctx.clock.t += 31000;
  const code = generateSync({ secret: editor.secret, epoch: ctx.clock.t / 1000 });
  const done = await agent.post("/mfa/verify").type("form").send({ _csrf: extractToken(mp.text), code });
  assert.equal(done.status, 303);
  return agent;
}

async function createSampleInquiry() {
  const saved = await saveInquiry(ctx.db, {
    values: {
      inquiryTypeId: lookups.inquiryTypes[0].id,
      firstName: "Pat",
      lastName: "Tester",
      email: `pat-${Date.now()}-${Math.random()}@example.test`,
      phone: "",
      organization: "Island Works",
      individual: false,
      jobTitle: "",
      countryId: lookups.countries[0].id,
      stateRegion: "",
      pillarIds: [lookups.pillars[0].id],
      supportTypeIds: [lookups.supportTypes[0].id],
      givingRangeId: null,
      universityProgram: "",
      message: "Looking to partner on jobs training.",
      newsletter: false,
    },
    typeName: lookups.inquiryTypes[0].name,
    sourcePage: "/inquire",
    isSpam: false,
  });
  return saved.inquiryId;
}

test("Staff Portal loads admin.css and Staff Portal badge on /admin/inquiries/:id, while public pages do not", async () => {
  const agent = await signIn();
  const id = await createSampleInquiry();

  const staffPage = await agent.get(`/admin/inquiries/${id}`);
  assert.equal(staffPage.status, 200);
  assert.match(staffPage.text, /\/css\/admin\.css\?v=staff-portal-11/);
  assert.match(staffPage.text, /Staff Portal/);
  assert.match(staffPage.text, /\/js\/crm-inquiry\.js/);

  const pubPage = await agent.get("/");
  assert.equal(pubPage.status, 200);
  assert.doesNotMatch(pubPage.text, /\/css\/admin\.css/);
  assert.doesNotMatch(pubPage.text, /Staff Portal/);
});

test("CRM inquiry AJAX endpoints return JSON state with CSRF protection and persist changes", async () => {
  const agent = await signIn();
  const id = await createSampleInquiry();
  const page = await agent.get(`/admin/inquiries/${id}`);
  const csrf = extractToken(page.text);
  const headers = { Accept: "application/json", "X-Requested-With": "fetch" };

  // Missing CSRF must still be rejected with 403 in JSON mode.
  const noCsrf = await agent.post(`/admin/inquiries/${id}/triage/run`).set(headers).type("form").send({});
  assert.equal(noCsrf.status, 403);

  // Re-run triage via JSON
  const runRes = await agent.post(`/admin/inquiries/${id}/triage/run`).set(headers).type("form").send({ _csrf: csrf });
  assert.equal(runRes.status, 200);
  assert.equal(runRes.body.ok, true);
  assert.equal(runRes.body.suggestion.type_name, "Business");
  assert.match(runRes.body.suggestion.sourceLabel, /Suggested by AI \(GLM 5\)/);

  // Accept suggestion via JSON
  const acceptRes = await agent.post(`/admin/inquiries/${id}/triage/accept`).set(headers).type("form").send({ _csrf: csrf });
  assert.equal(acceptRes.status, 200);
  assert.equal(acceptRes.body.ok, true);
  assert.equal(acceptRes.body.inquiry.type_name, "Business");

  // Change suggestion via JSON
  const donorId = lookups.inquiryTypes.find((x) => x.name === "Donor").id;
  const changeRes = await agent
    .post(`/admin/inquiries/${id}/triage/change`)
    .set(headers)
    .type("form")
    .send({ _csrf: csrf, type_id: String(donorId), pillar_id: "", owner_user_id: "" });
  assert.equal(changeRes.status, 200);
  assert.equal(changeRes.body.ok, true);
  assert.equal(changeRes.body.inquiry.type_name, "Donor");

  // Generate draft via JSON
  const draftRes = await agent.post(`/admin/inquiries/${id}/draft`).set(headers).type("form").send({ _csrf: csrf });
  assert.equal(draftRes.status, 200);
  assert.equal(draftRes.body.ok, true);
  assert.equal(draftRes.body.draft.source, "ai");
  assert.match(draftRes.body.draft.text, /Hello Pat, thank you for reaching out to us\./);

  // Update status & owner via JSON
  const statuses = await ctx.db("crm_status").orderBy("status_id");
  const stRes = await agent.post(`/admin/inquiries/${id}/status`).set(headers).type("form").send({ _csrf: csrf, status_id: String(statuses.at(-1).status_id) });
  assert.equal(stRes.status, 200);
  assert.equal(stRes.body.inquiry.status_id, statuses.at(-1).status_id);

  const owRes = await agent.post(`/admin/inquiries/${id}/owner`).set(headers).type("form").send({ _csrf: csrf, owner_user_id: String(editor.userId) });
  assert.equal(owRes.status, 200);
  assert.equal(owRes.body.inquiry.owner_user_id, editor.userId);
});
