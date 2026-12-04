"use strict";

// Form editor with the LIVE default: second-admin approval OFF (SITE_REQUIRE_SECOND_ADMIN unset).
// One admin must be able to add a question, publish it, see it on /inquire, have a visitor's answer
// saved in inquiry.custom_answers and shown in the CRM, then remove it and publish again.
// Core fields (name, email, message, type, consent) can never be removed.
// site-editor.test.js covers the same flow with the two-admin rule turned on.
delete process.env.SITE_REQUIRE_SECOND_ADMIN;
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
let admin;

test.before(async () => {
  testDb = await startTestDatabase();
  ctx = makeTestApp(testDb.env, { bcryptCost: 4 });
  const db = ctx.db;
  const passwords = createPasswords({ cost: 4 });
  const mfa = createMfa({ key: ctx.config.mfaKey, db });
  const role = await db("role").where({ role_name: "admin" }).first("role_id");
  const secret = generateSecret();
  const [u] = await db("staff_user").insert({
    email: "solo-form-admin@example.test", first_name: "Solo", last_name: "Admin", role_id: role.role_id,
    password_hash: await passwords.hash("a long passphrase 123"), mfa_enabled: true,
  }).returning("user_id");
  await db("staff_user").where({ user_id: u.user_id }).update({ mfa_secret: mfa.encrypt(secret, u.user_id) });
  admin = { email: "solo-form-admin@example.test", password: "a long passphrase 123", secret };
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

test("one admin adds, publishes, collects, removes and republishes a custom question", async () => {
  const author = await signIn(admin);
  const visitor = request.agent(ctx.app);
  const builder = "/admin/site-editor/inquiry-form";
  const area = "/admin/site-editor/inquire";
  const editor = await author.get(builder + "/edit").expect(200);
  const _csrf = extractToken(editor.text);
  // The page must not tell a lone admin to wait for a second admin (the rule is off).
  assert.doesNotMatch(editor.text, /another administrator approves|A different administrator approves/);

  // Add two questions; order is kept (first added shows first).
  const label = "How did you hear about us?";
  await author.post(builder).type("form").send({ _csrf, action: "save", label, type: "text", required: "1" }).expect(303);
  await author.post(builder).type("form").send({ _csrf, action: "save", label: "Anything else?", type: "textarea" }).expect(303);
  // Choice question: needs at least two options (one per line); blank lines and repeats are dropped.
  await author.post(builder).type("form").send({ _csrf, action: "save", label: "Best time to call?", type: "choice", options: "Morning" }).expect(422);
  await author.post(builder).type("form").send({
    _csrf, action: "save", label: "Best time to call?", type: "choice", required: "1", options: "Morning\n\nAfternoon\nMorning",
  }).expect(303);
  const after = await author.get(builder + "/edit").expect(200);
  assert.match(after.text, />Morning\nAfternoon<\/textarea>/);
  assert.ok(after.text.indexOf(label) < after.text.indexOf("Anything else?"));

  // Core fields offer no Remove button, and a forged removal is refused.
  for (const core of ["first_name", "last_name", "email", "message", "inquiry_type", "consent"]) {
    assert.doesNotMatch(after.text, new RegExp(`name="remove_widget" value="${core}"`));
  }
  const token = after.text.match(/name="layout_token" value="([^"]+)"/)[1];
  await author.post(builder).type("form").send({ _csrf, action: "layout", layout_token: token, remove_widget: "email" }).expect(422);

  // Draft only: the public form does not change until publish.
  assert.doesNotMatch((await visitor.get("/inquire").expect(200)).text, /How did you hear about us/);

  // Same admin submits and approves (allowed while the second-admin rule is off).
  async function publish() {
    await author.post(area + "/submit").type("form").send({ _csrf }).expect(303);
    const review = await author.get(area).expect(200);
    assert.match(review.text, /Approve and publish/);
    await author.post(area + "/approve").type("form").send({ _csrf: extractToken(review.text) }).expect(303);
  }
  await publish();
  const live = await visitor.get("/inquire").expect(200);
  assert.match(live.text, /How did you hear about us/);
  const field = live.text.match(/name="(question_[0-9a-f]{12})"/)[1];
  const choice = live.text.match(/<select id="f-(question_[0-9a-f]{12})"/)[1];
  assert.match(live.text, /<option>Morning<\/option><option>Afternoon<\/option>/);

  // A visitor's answer is saved in custom_answers and shows on the staff inquiry page.
  const first = async (table, column) => (await ctx.db(table).first(column))[column];
  ctx.clock.t += 5000;
  const base = {
    _csrf: extractToken(live.text), inquiry_type: (await ctx.db("inquiry_type").where({ type_name: "Other" }).first()).inquiry_type_id,
    first_name: "Solo", last_name: "Visitor", email: "solo-form-visitor@example.test", individual: "on",
    country: await first("country", "country_id"), pillar: await first("pillar", "pillar_id"),
    support: await first("support_type", "support_type_id"), message: "Hello.", consent: "on", [field]: "A friend",
  };
  const post = (extra) => visitor.post("/inquire").type("form").send({ ...base, ...extra });
  // A value that is not one of the options is refused; a listed option is saved.
  assert.match((await post({ [choice]: "Evening" }).expect(422)).text, /Please choose one of the options/);
  await post({ [choice]: "Afternoon" }).expect(303);
  const inquiry = await ctx.db("inquiry").join("contact", "inquiry.contact_id", "contact.contact_id")
    .where("contact.email", "solo-form-visitor@example.test").first("inquiry.inquiry_id", "inquiry.custom_answers");
  assert.equal(inquiry.custom_answers[0].answer, "A friend");
  assert.equal(inquiry.custom_answers.find((a) => a.label === "Best time to call?").answer, "Afternoon");
  const crm = await author.get(`/admin/inquiries/${inquiry.inquiry_id}`).expect(200);
  assert.match(crm.text, /How did you hear about us\?<\/strong>/);

  // Remove the question with its own Remove button, publish, and the public form no longer asks it.
  await author.post(builder).type("form").send({ _csrf, action: "remove", question_id: field.slice("question_".length) }).expect(303);
  assert.doesNotMatch((await author.get(builder + "/edit").expect(200)).text, /How did you hear about us/);
  await publish();
  const final = (await visitor.get("/inquire").expect(200)).text;
  assert.doesNotMatch(final, /How did you hear about us/);
  assert.match(final, /Anything else\?/);
  // The past answer keeps its label snapshot in the CRM.
  assert.match((await author.get(`/admin/inquiries/${inquiry.inquiry_id}`).expect(200)).text, /How did you hear about us\?<\/strong>/);
});
