// Staff invite links: a new user gets a one-time "choose your password" email instead of the admin
// seeing a temporary password; admins can "Resend invite". Real PostgreSQL 18, a fake mail
// transport (no real email is ever sent), and only example.* addresses.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { generateSync } = require("otplib");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp, extractToken } = require("./helpers/app");
const { createPasswords } = require("../src/services/passwords");
const { createInviteLinks, INVITE_TTL_MS } = require("../src/services/inviteLinks");

const PW = "correct horse battery staple";
const NEW_PW = "a fresh invite passphrase";
const EMAIL_CFG = { enabled: true, useSes: false, from: "no-reply@example.com", replyTo: "team@example.org", staffAlertEmail: "", region: "us-east-2", baseUrl: "https://site.example.org" };
const BIG = { loginRateLimit: { max: 1000, windowMs: 1000 }, loginAccountRateLimit: { max: 1000, windowMs: 1000 } };

// Fake transport: records messages; `behaviour` can throw to simulate a failed send.
const fake = {
  sent: [],
  behaviour: null,
  async send(m) {
    if (this.behaviour) await this.behaviour(m);
    this.sent.push(m);
    return { messageId: "fake" };
  },
};

let testDb, ctx;
let n = 0;
const uniq = (p) => `${p}${++n}@example.test`;

test.before(async () => {
  testDb = await startTestDatabase();
  ctx = makeTestApp(testDb.env, { bcryptCost: 4, email: EMAIL_CFG, ...BIG }, { transport: fake });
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
});

async function addUser(role) {
  const email = uniq(role);
  const roleRow = await ctx.db("role").where({ role_name: role }).first();
  const [row] = await ctx.db("staff_user").insert({ email, first_name: "Test", last_name: role, role_id: roleRow.role_id, password_hash: await createPasswords({ cost: 4 }).hash(PW) }).returning("user_id");
  return { email, userId: row.user_id };
}
async function postLogin(agent, email, password) {
  const login = await agent.get("/login");
  return agent.post("/login").type("form").send({ _csrf: extractToken(login.text), email, password });
}
async function signIn(email) {
  const agent = request.agent(ctx.app);
  assert.equal((await postLogin(agent, email, PW)).headers.location, "/mfa/setup");
  const page = await agent.get("/mfa/setup");
  const secret = page.text.match(/class="secret">([A-Z2-7 ]+)</)[1].replace(/ /g, "");
  const done = await agent.post("/mfa/setup").type("form").send({ _csrf: extractToken(page.text), code: generateSync({ secret, epoch: ctx.clock.t / 1000 }) });
  assert.equal(done.status, 303);
  return agent;
}
const roleId = async (name) => (await ctx.db("role").where({ role_name: name }).first()).role_id;
const linkIn = (m) => m.text.match(/(https:\/\/site\.example\.org\/set-password\?token=[A-Za-z0-9_.-]+)/)[1];
const tokenOf = (link) => new URL(link).searchParams.get("token");

// Opens the form for a token and posts a password. Returns the POST response.
async function choosePassword(token, password = NEW_PW, confirm = password) {
  const agent = request.agent(ctx.app);
  const form = await agent.get(`/set-password?token=${token}`);
  const csrfPage = form.status === 200 ? form : await agent.get("/login"); // a bad link has no form; borrow a CSRF token
  return agent.post("/set-password").type("form").send({ _csrf: extractToken(csrfPage.text), token, new_password: password, confirm_password: confirm });
}

test("create user -> invite email with link -> choose password -> sign in (MFA setup next) -> link is now used up", async () => {
  const admin = await signIn((await addUser("admin")).email);
  const email = uniq("invitee");
  const _csrf = extractToken((await admin.get("/admin/users")).text);
  const created = await admin.post("/admin/users").type("form").send({ _csrf, email, first_name: "Nia", last_name: "Tester", role_id: await roleId("viewer") });
  assert.equal(created.status, 201);
  assert.match(created.text, /Invite sent to/);
  assert.ok(!created.text.includes("set-password?token="), "link is not shown when the email went out");

  const msg = fake.sent.find((m) => m.to === email);
  assert.ok(msg, "invite email sent");
  assert.match(msg.text, /Hello Nia/);
  assert.match(msg.text, /administrator created a Solomon Rise staff account/);
  assert.match(msg.text, /Your role: Viewer/);
  assert.match(msg.text, /expires in 72 hours/);
  assert.match(msg.text, /two-step sign-in/);
  const link = linkIn(msg);
  assert.ok(msg.html.includes("set-password?token="));

  // audit: outcome only, never the address or the token
  const row = await ctx.db("staff_user").where({ email }).first();
  const audits = await ctx.db("audit_log").where({ record_id: row.user_id }).whereRaw("details->>'event' = 'staff_invite'");
  assert.equal(audits.length, 1);
  assert.equal(audits[0].details.outcome, "sent");
  assert.ok(!JSON.stringify(audits[0].details).includes("@"));
  assert.ok(!JSON.stringify(audits[0].details).includes(tokenOf(link)));

  // the form shows; rules apply; then a good password works
  const form = await request(ctx.app).get(new URL(link).pathname + new URL(link).search);
  assert.equal(form.status, 200);
  assert.match(form.text, /Choose your password/);
  assert.equal((await choosePassword(tokenOf(link), "short")).status, 422);
  assert.equal((await choosePassword(tokenOf(link), NEW_PW, "something else entirely")).status, 422);
  const ok = await choosePassword(tokenOf(link));
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.location, "/login?set=1");
  assert.match((await request(ctx.app).get("/login?set=1")).text, /Your password is set/);
  assert.equal((await ctx.db("audit_log").where({ record_id: row.user_id }).whereRaw("details->>'event' = 'password_set_from_invite'")).length, 1);

  // signs in with the new password; first sign in goes to two-step setup (not logged in automatically)
  assert.equal((await postLogin(request.agent(ctx.app), email, NEW_PW)).headers.location, "/mfa/setup");

  // the same link is now rejected (password_hash changed, so the HMAC no longer matches)
  assert.equal((await request(ctx.app).get(`/set-password?token=${tokenOf(link)}`)).status, 410);
  const again = await choosePassword(tokenOf(link), "another long passphrase");
  assert.equal(again.status, 410);
  assert.match(again.text, /not valid any more/);
  assert.equal((await postLogin(request.agent(ctx.app), email, "another long passphrase")).status, 401);
});

test("expired, tampered and garbage tokens are rejected; inactive users can't use a link", async () => {
  const u = await addUser("viewer");
  const row = await ctx.db("staff_user").where({ user_id: u.userId }).first();
  const links = createInviteLinks({ secret: ctx.config.sessionSecret, now: () => ctx.clock.t });
  const token = links.makeToken(row);
  assert.equal((await request(ctx.app).get(`/set-password?token=${token}`)).status, 200);

  // tampered: change one character of the signature, or point the payload at another user
  const flip = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");
  assert.equal((await request(ctx.app).get(`/set-password?token=${flip}`)).status, 410);
  const other = await addUser("viewer");
  const forged = `${Buffer.from(`${other.userId}.${Date.now() + 1e6}`).toString("base64url")}.${token.split(".")[1]}`;
  assert.equal((await choosePassword(forged)).status, 410);
  for (const junk of ["", "abc", "a.b.c", "%%%"]) assert.equal((await request(ctx.app).get(`/set-password?token=${encodeURIComponent(junk)}`)).status, 410);
  // a token signed with a different secret
  const wrongKey = createInviteLinks({ secret: "another-secret-another-secret-1234", now: () => ctx.clock.t }).makeToken(row);
  assert.equal((await request(ctx.app).get(`/set-password?token=${wrongKey}`)).status, 410);

  // expired: move the app clock past 72 hours
  const saved = ctx.clock.t;
  ctx.clock.t = saved + INVITE_TTL_MS + 1000;
  try {
    assert.equal((await choosePassword(token)).status, 410);
  } finally {
    ctx.clock.t = saved;
  }
  // the password did not change
  assert.equal((await ctx.db("staff_user").where({ user_id: u.userId }).first()).password_hash, row.password_hash);

  // inactive user
  await ctx.db("staff_user").where({ user_id: u.userId }).update({ is_active: false });
  assert.equal((await choosePassword(token)).status, 410);
});

test("resend invite: admin only, CSRF protected, sends a fresh link; failed email shows the link once", async () => {
  const admin = await signIn((await addUser("admin")).email);
  const target = await addUser("field");
  const _csrf = extractToken((await admin.get("/admin/users")).text);
  assert.match((await admin.get("/admin/users")).text, new RegExp(`/admin/users/${target.userId}/send-invite`));

  // no CSRF token -> refused, nothing sent
  assert.equal((await admin.post(`/admin/users/${target.userId}/send-invite`).type("form").send({})).status, 403);
  assert.ok(!fake.sent.some((m) => m.to === target.email));

  const res = await admin.post(`/admin/users/${target.userId}/send-invite`).type("form").send({ _csrf });
  assert.equal(res.status, 200);
  assert.match(res.text, /Invite sent to/);
  const msg = fake.sent.find((m) => m.to === target.email);
  assert.ok(msg);
  assert.equal((await choosePassword(tokenOf(linkIn(msg)))).status, 303);
  assert.equal((await postLogin(request.agent(ctx.app), target.email, NEW_PW)).headers.location, "/mfa/setup");

  // the email fails -> the admin sees the link once, with the fallback wording
  fake.behaviour = async () => { throw new Error("down"); };
  const failed = await admin.post(`/admin/users/${target.userId}/send-invite`).type("form").send({ _csrf });
  assert.equal(failed.status, 200);
  assert.match(failed.text, /Email is off or the invite email failed/);
  const shown = failed.text.match(/class="temp-password invite-link">([^<]+)</)[1].replace(/&amp;/g, "&");
  assert.ok(!(await admin.get("/admin/users")).text.includes(shown), "not shown again");
  const failedAudit = await ctx.db("audit_log").where({ record_id: target.userId }).whereRaw("details->>'event' = 'staff_invite'").orderBy("audit_id", "desc").first();
  assert.equal(failedAudit.details.outcome, "failed");

  // Staff (editor) and Viewer accounts can't resend invites
  for (const role of ["editor", "viewer"]) {
    const agent = await signIn((await addUser(role)).email);
    const page = await agent.get(role === "editor" ? "/admin/users" : "/admin");
    const t = extractToken(page.text);
    const r = await agent.post(`/admin/users/${target.userId}/send-invite`).type("form").send({ _csrf: t });
    assert.equal(r.status, 403, `${role} is refused`);
  }
});

test("Staff (editor) creating a user also sends the invite", async () => {
  const editor = await signIn((await addUser("editor")).email);
  const email = uniq("fieldnew");
  const _csrf = extractToken((await editor.get("/admin/users")).text);
  const r = await editor.post("/admin/users").type("form").send({ _csrf, email, first_name: "Ana", last_name: "Field", role_id: await roleId("field") });
  assert.equal(r.status, 201);
  assert.ok(fake.sent.some((m) => m.to === email && /Your role: Field staff/.test(m.text)));
  assert.ok(!r.text.includes("/send-invite"), "Staff don't see the Resend invite button");
});

// ---------- Staff users search (same GET-form pattern as the other staff lists) ----------
test("Staff users search: by part of the email or name, role and status filters, % is literal, friendly empty message", async () => {
  const admin = await signIn((await addUser("admin")).email);
  const roleRow = await ctx.db("role").where({ role_name: "field" }).first();
  const hash = await createPasswords({ cost: 4 }).hash(PW);
  await ctx.db("staff_user").insert([
    { email: "zebra.searchable@example.test", first_name: "Quilla", last_name: "Searchperson", role_id: roleRow.role_id, password_hash: hash },
    { email: "gone.searchable@example.test", first_name: "Olwen", last_name: "Departed", role_id: roleRow.role_id, password_hash: hash, is_active: false },
  ]);
  const byEmail = await admin.get("/admin/users?q=ZEBRA.SEARCH");
  assert.equal(byEmail.status, 200);
  assert.match(byEmail.text, /zebra\.searchable@example\.test/);
  assert.ok(!byEmail.text.includes("gone.searchable@example.test"));
  assert.match(byEmail.text, /1 matching user\./);
  assert.match((await admin.get("/admin/users?q=quilla%20search")).text, /zebra\.searchable@example\.test/, "first + last name");
  // status filter
  const inactive = await admin.get("/admin/users?q=searchable&status=inactive");
  assert.match(inactive.text, /gone\.searchable@example\.test/);
  assert.ok(!inactive.text.includes("zebra.searchable@example.test"));
  // role filter
  assert.ok(!(await admin.get("/admin/users?q=searchable&role=admin")).text.includes("searchable@example.test"));
  // % and _ are matched literally, not as wildcards
  const none = await admin.get("/admin/users?q=%25%25%25");
  assert.match(none.text, /No users match this search/);
  // the search stays on the action forms so it survives the reload after an action
  assert.match(byEmail.text, /reset-mfa\?q=ZEBRA\.SEARCH"/);
});
