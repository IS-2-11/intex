// Staff sign-in, MFA, roles, user admin and audit log, against a real PostgreSQL 18.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { generateSync } = require("otplib");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp, extractToken } = require("./helpers/app");
const { createAdmin } = require("../scripts/create-admin");
const { createUsers } = require("../src/services/users");
const { createPasswords } = require("../src/services/passwords");
const { requireLogin, requireRole, requirePublish, safeNext } = require("../src/middleware/auth");
const { createGraderAccounts, disableGraderAccounts } = require("../scripts/create-grader-accounts");
const { loadConfig } = require("../src/config");
const { createMfa } = require("../src/services/mfa");

const PW = "correct horse battery staple";
const FAST = { bcryptCost: 4 }; // bcrypt cost 4 only to keep tests quick; production default is 12
const BIG = { loginRateLimit: { max: 1000, windowMs: 1000 }, loginAccountRateLimit: { max: 1000, windowMs: 1000 } };

let testDb, ctx, users;
const secrets = {}; // email -> TOTP secret (learned during setup)
let n = 0;
const uniq = (p) => `${p}${++n}@example.test`;

test.before(async () => {
  testDb = await startTestDatabase();
  ctx = makeTestApp(testDb.env, { ...FAST, ...BIG });
  users = createUsers({ db: ctx.db, passwords: createPasswords({ cost: 4 }) });
});
test.after(async () => {
  ctx?.app.locals.sessionStore.close();
  await ctx?.db.destroy();
  await testDb?.stop();
});

// ---------- helpers ----------
async function addUser(role, { email = uniq(role), active = true, password = PW } = {}) {
  const roleRow = await ctx.db("role").where({ role_name: role }).first();
  const passwords = createPasswords({ cost: 4 });
  const [row] = await ctx.db("staff_user").insert({ email, first_name: "Test", last_name: role, role_id: roleRow.role_id, password_hash: await passwords.hash(password), is_active: active }).returning("user_id");
  return { email, userId: row.user_id, password };
}
const csrfFrom = async (agent, path = "/login") => extractToken((await agent.get(path)).text);
const code = (secret, offsetSteps = 0) => generateSync({ secret, epoch: ctx.clock.t / 1000 + offsetSteps * 30 });
const sidOf = (res) => (res.headers["set-cookie"] || []).map((c) => c.match(/^srca_sid=([^;]+)/)).filter(Boolean).pop()?.[1];

async function postLogin(agent, email, password, extra = {}) {
  const _csrf = await csrfFrom(agent, "/login");
  return agent.post("/login").type("form").send({ _csrf, email, password, ...extra });
}

// Full sign in (password + code). Enrols MFA on the user's first sign in. Returns a signed-in agent.
async function signIn(email, password = PW) {
  const agent = request.agent(ctx.app);
  const res = await postLogin(agent, email, password);
  assert.equal(res.status, 303, "password step should redirect");
  if (res.headers.location === "/mfa/setup") {
    const page = await agent.get("/mfa/setup");
    secrets[email] = page.text.match(/class="secret">([A-Z2-7 ]+)</)[1].replace(/ /g, "");
    const done = await agent.post("/mfa/setup").type("form").send({ _csrf: extractToken(page.text), code: code(secrets[email]) });
    assert.equal(done.status, 303);
    return agent;
  }
  assert.equal(res.headers.location, "/mfa/verify");
  ctx.clock.t += 31000; // a fresh 30 second step so the code isn't a replay of the last one
  const page = await agent.get("/mfa/verify");
  const done = await agent.post("/mfa/verify").type("form").send({ _csrf: extractToken(page.text), code: code(secrets[email]) });
  assert.equal(done.status, 303);
  return agent;
}

// ---------- sign in ----------
test("login page renders with labelled fields; footer links to it from public pages", async () => {
  const res = await request(ctx.app).get("/login");
  assert.equal(res.status, 200);
  assert.match(res.text, /<label for="f-email">/);
  assert.match(res.text, /autocomplete="username"/);
  assert.match(res.text, /Lost access to your authenticator\? Contact your administrator for an MFA reset\./);
  assert.match(res.text, /autocomplete="current-password"/);
  assert.match(res.headers["cache-control"], /no-store/);
  const home = await request(ctx.app).get("/");
  assert.match(home.text, /href="\/login">Staff sign in/);
});

test("the shipped app has no one-click test sign-in, even with the former local flag", async () => {
  const oldFlag = process.env.DEV_LOGIN_BYPASS;
  process.env.DEV_LOGIN_BYPASS = "1";
  let preview;
  try {
    // The route used to mount at app creation when given this flag in development.
    preview = makeTestApp(testDb.env, { ...FAST, isProduction: false });
    const agent = request.agent(preview.app);
    const login = await agent.get("/login").expect(200);
    assert.doesNotMatch(login.text, /href="\/dev\/sign-in"/);
    await agent.get("/dev/sign-in").set("Host", "localhost").expect(404);
    await agent.get("/dev/sign-in/admin%40example.com").set("Host", "localhost").expect(404);
    const admin = await agent.get("/admin/site-editor").expect(303);
    assert.match(admin.headers.location, /^\/login\?next=/);
  } finally {
    if (oldFlag === undefined) delete process.env.DEV_LOGIN_BYPASS;
    else process.env.DEV_LOGIN_BYPASS = oldFlag;
    preview?.app.locals.sessionStore.close();
    await preview?.db.destroy();
  }
});

test("wrong password, unknown email and inactive user all get the same generic error and are audited without the password", async () => {
  const good = await addUser("viewer");
  const inactive = await addUser("viewer", { active: false });
  const attempts = [[good.email, "wrong password here"], [uniq("nobody"), PW], [inactive.email, PW]];
  const texts = [];
  for (const [email, pw] of attempts) {
    const res = await postLogin(request.agent(ctx.app), email, pw);
    assert.equal(res.status, 401);
    texts.push(res.text.match(/id="login-error"><p>([^<]+)</)[1]);
    assert.ok(!res.text.includes("wrong password here"), "the typed password is never echoed back");
  }
  assert.equal(new Set(texts).size, 1, "same message every time");
  const rows = await ctx.db("audit_log").whereRaw("details->>'event' = 'login_failed'").select("*");
  assert.ok(rows.length >= 3);
  assert.ok(!JSON.stringify(rows).includes("wrong password here"));
  assert.ok(!JSON.stringify(rows).includes("example.test"), "no email in audit rows");
});

test("password alone is not enough; MFA setup shows QR + secret, stores the secret encrypted, rejects a wrong code, then signs in", async () => {
  const u = await addUser("editor");
  const agent = request.agent(ctx.app);
  const res = await postLogin(agent, u.email, PW);
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, "/mfa/setup");
  const pendingSid = sidOf(res);
  assert.ok(pendingSid);
  // Staff pages still refuse a session that has only passed the password step.
  const blocked = await agent.get("/admin");
  assert.equal(blocked.status, 303);
  assert.match(blocked.headers.location, /^\/login\?next=/);

  const page = await agent.get("/mfa/setup");
  assert.equal(page.status, 200);
  assert.match(page.text, /src="data:image\/png;base64,/);
  const secret = page.text.match(/class="secret">([A-Z2-7 ]+)</)[1].replace(/ /g, "");
  const again = await agent.get("/mfa/setup");
  assert.ok(again.text.includes(page.text.match(/class="secret">([A-Z2-7 ]+)</)[1]), "refresh keeps the same secret");

  const row = await ctx.db("staff_user").where({ user_id: u.userId }).first();
  assert.ok(row.mfa_secret.startsWith("v1:"));
  assert.ok(!row.mfa_secret.includes(secret), "secret is not stored in plain text");
  assert.equal(row.mfa_enabled, false);

  const token = extractToken(page.text);
  const wrong = await agent.post("/mfa/setup").type("form").send({ _csrf: token, code: "000000" });
  assert.equal(wrong.status, 401);
  assert.equal((await ctx.db("staff_user").where({ user_id: u.userId }).first()).mfa_enabled, false);

  const ok = await agent.post("/mfa/setup").type("form").send({ _csrf: token, code: code(secret) });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.location, "/admin");
  assert.notEqual(sidOf(ok), pendingSid, "session id is replaced when sign in completes");
  const after = await ctx.db("staff_user").where({ user_id: u.userId }).first();
  assert.equal(after.mfa_enabled, true);
  assert.ok(after.last_login_at);
  const home = await agent.get("/admin");
  assert.equal(home.status, 200);
  assert.match(home.headers["cache-control"], /no-store/);
  assert.match(home.text, /Sign out/);
  secrets[u.email] = secret;

  // an old session id can't be reused: the pre-MFA session is gone
  const stale = await request(ctx.app).get("/admin").set("Cookie", `srca_sid=s%3A${pendingSid}`);
  assert.equal(stale.status, 303);
});

test("MFA verify: wrong code fails, a used code can't be replayed, the next step works; ±1 step is accepted", async () => {
  const u = await addUser("viewer");
  await signIn(u.email); // enrols
  const secret = secrets[u.email];

  const agent = request.agent(ctx.app);
  await postLogin(agent, u.email, PW);
  let page = await agent.get("/mfa/verify");
  assert.equal(page.status, 200);
  assert.match(page.text, /autocomplete="one-time-code"/);
  const token = extractToken(page.text);

  // The setup code is still in the same 30 s step, so it is a replay.
  const replay = await agent.post("/mfa/verify").type("form").send({ _csrf: token, code: code(secret) });
  assert.equal(replay.status, 401);

  ctx.clock.t += 31000;
  const wrong = await agent.post("/mfa/verify").type("form").send({ _csrf: token, code: "123456" });
  assert.equal(wrong.status, 401);

  // A code from the previous step is accepted (±1 step for clock drift) once it's newer than the last used step.
  ctx.clock.t += 61000;
  const drift = await agent.post("/mfa/verify").type("form").send({ _csrf: token, code: code(secret, -1) });
  assert.equal(drift.status, 303);
  assert.equal(drift.headers.location, "/admin");
  assert.equal((await agent.get("/admin")).status, 200);

  // Using that same code again in a brand new sign in is rejected.
  const agent2 = request.agent(ctx.app);
  await postLogin(agent2, u.email, PW);
  page = await agent2.get("/mfa/verify");
  const replay2 = await agent2.post("/mfa/verify").type("form").send({ _csrf: extractToken(page.text), code: code(secret, -1) });
  assert.equal(replay2.status, 401);
  const audited = await ctx.db("audit_log").where({ user_id: u.userId }).whereRaw("details->>'event' = 'mfa_failed'");
  assert.ok(audited.length >= 2);
});

test("MFA secrets are bound to their user and need the right key", () => {
  const cfg = loadConfig({ NODE_ENV: "test", SESSION_SECRET: "a".repeat(40) });
  const m = createMfa({ key: cfg.mfaKey, db: null });
  const enc = m.encrypt("JBSWY3DPEHPK3PXP", 7);
  assert.equal(m.decrypt(enc, 7), "JBSWY3DPEHPK3PXP");
  assert.throws(() => m.decrypt(enc, 8), "another user's id must not decrypt it");
  const other = createMfa({ key: loadConfig({ NODE_ENV: "test", SESSION_SECRET: "b".repeat(40) }).mfaKey, db: null });
  assert.throws(() => other.decrypt(enc, 7));
  const hex = "0123456789abcdef".repeat(4);
  assert.deepEqual(loadConfig({ NODE_ENV: "test", SESSION_SECRET: "a".repeat(40), MFA_ENCRYPTION_KEY: hex }).mfaKey, Buffer.from(hex, "hex"));
  assert.throws(() => loadConfig({ NODE_ENV: "test", MFA_ENCRYPTION_KEY: "short" }), /MFA_ENCRYPTION_KEY/);
});

test("session cookie is httpOnly + SameSite=Lax, and Secure in production", async () => {
  const u = await addUser("viewer");
  const res = await postLogin(request.agent(ctx.app), u.email, PW);
  const cookie = res.headers["set-cookie"].find((c) => c.startsWith("srca_sid="));
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);
  assert.doesNotMatch(cookie, /Secure/i); // plain http in tests

  const prod = makeTestApp(testDb.env, { ...FAST, ...BIG, isProduction: true, trustProxyHops: 1 });
  try {
    // Secure cookies aren't replayed by the test agent over http, so pass the CSRF cookie by hand.
    const page = await request(prod.app).get("/login").set("X-Forwarded-Proto", "https");
    const csrfCookie = page.headers["set-cookie"].find((c) => c.startsWith("srca_staff_csrf=")).split(";")[0];
    assert.match(page.headers["set-cookie"].join(), /srca_staff_csrf=[^;]+;[^]*Secure/i);
    const r = await request(prod.app).post("/login").set("X-Forwarded-Proto", "https").set("Cookie", csrfCookie).type("form").send({ _csrf: extractToken(page.text), email: u.email, password: PW });
    assert.match(r.headers["set-cookie"].find((c) => c.startsWith("srca_sid=")), /Secure/i);
  } finally {
    prod.app.locals.sessionStore.close();
    await prod.db.destroy();
  }
});

test("logout destroys the session (and needs the CSRF token)", async () => {
  const u = await addUser("viewer");
  const agent = await signIn(u.email);
  const noToken = await agent.post("/logout").type("form").send({});
  assert.equal(noToken.status, 403);
  assert.equal((await agent.get("/admin")).status, 200);

  const token = extractToken((await agent.get("/admin")).text);
  const out = await agent.post("/logout").type("form").send({ _csrf: token });
  assert.equal(out.status, 303);
  assert.equal(out.headers.location, "/login");
  assert.equal((await agent.get("/admin")).status, 303);
  assert.ok((await ctx.db("audit_log").where({ user_id: u.userId }).whereRaw("details->>'event' = 'logout'")).length === 1);
});

test("POST forms need a CSRF token", async () => {
  const u = await addUser("viewer");
  const login = await request(ctx.app).post("/login").type("form").send({ email: u.email, password: PW });
  assert.equal(login.status, 403);
  const admin = await addUser("admin");
  const agent = await signIn(admin.email);
  assert.equal((await agent.post("/admin/users").type("form").send({ email: uniq("x"), first_name: "A", last_name: "B", role_id: 1 })).status, 403);
  assert.equal((await agent.post("/account/password").type("form").send({ current_password: PW, new_password: "x".repeat(20), confirm_password: "x".repeat(20) })).status, 403);
});

test("rate limit: repeated failures lock the account and the address for a while, even with the right password", async () => {
  const limited = makeTestApp(testDb.env, { ...FAST });
  try {
    const u = await addUser("viewer");
    const agent = request.agent(limited.app);
    const go = async (pw) => {
      const t = extractToken((await agent.get("/login")).text);
      return agent.post("/login").type("form").send({ _csrf: t, email: u.email, password: pw });
    };
    for (let i = 0; i < 5; i++) assert.equal((await go("wrong wrong wrong")).status, 401);
    const blocked = await go(PW);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers["retry-after"], "900");
  } finally {
    limited.app.locals.sessionStore.close();
    await limited.db.destroy();
  }
});

test("session idle timeout and 12 hour absolute limit", async () => {
  const u = await addUser("viewer");
  const agent = await signIn(u.email);
  assert.equal((await agent.get("/admin")).status, 200);
  // Idle: the stored expiry passes
  await ctx.db.raw(`UPDATE "session" SET expire = now() - interval '1 minute' WHERE sess->>'userId' = ?`, [String(u.userId)]);
  assert.equal((await agent.get("/admin")).status, 303);

  const agent2 = await signIn(u.email);
  assert.equal((await agent2.get("/admin")).status, 200);
  await ctx.db.raw(`UPDATE "session" SET sess = jsonb_set(sess::jsonb, '{createdAt}', to_jsonb((extract(epoch from now()) * 1000)::bigint - 13 * 3600 * 1000))::json WHERE sess->>'userId' = ?`, [String(u.userId)]);
  assert.equal((await agent2.get("/admin")).status, 303);
});

// ---------- roles ----------
test("Staff (editor) see and manage only Viewer and Field staff users; admins manage everyone", async () => {
  const editorUser = await addUser("editor");
  const staff = await signIn(editorUser.email);
  const otherAdmin = await addUser("admin");
  const otherEditor = await addUser("editor");
  const v = await addUser("viewer");
  const roles = Object.fromEntries((await ctx.db("role").select("role_id", "role_name")).map((r) => [r.role_name, r.role_id]));
  const page = await staff.get("/admin/users");
  assert.equal(page.status, 200);
  assert.ok(page.text.includes(v.email), "sees viewers");
  assert.ok(!page.text.includes(otherAdmin.email) && !page.text.includes(otherEditor.email), "doesn't see admins or Staff");
  assert.doesNotMatch(page.text, /<option value="\d+"[^>]*>Administrator</);
  assert.doesNotMatch(page.text, /reset-password/);
  const csrf = extractToken(page.text);
  // Viewer -> Field staff: allowed.
  assert.equal((await staff.post(`/admin/users/${v.userId}/role`).type("form").send({ _csrf: csrf, role_id: roles.field })).status, 200);
  assert.equal((await ctx.db("staff_user").where({ user_id: v.userId }).first("role_id")).role_id, roles.field);
  // Field -> Admin, and changing an admin: refused.
  assert.equal((await staff.post(`/admin/users/${v.userId}/role`).type("form").send({ _csrf: csrf, role_id: roles.admin })).status, 422);
  assert.equal((await staff.post(`/admin/users/${otherAdmin.userId}/role`).type("form").send({ _csrf: csrf, role_id: roles.viewer })).status, 422);
  assert.equal((await ctx.db("staff_user").where({ user_id: otherAdmin.userId }).first("role_id")).role_id, roles.admin);
  // Create: viewer ok, admin refused. Reset / deactivate stay admin-only.
  assert.equal((await staff.post("/admin/users").type("form").send({ _csrf: csrf, email: uniq("newv"), first_name: "N", last_name: "V", role_id: roles.viewer })).status, 201);
  assert.equal((await staff.post("/admin/users").type("form").send({ _csrf: csrf, email: uniq("newa"), first_name: "N", last_name: "A", role_id: roles.admin })).status, 422);
  assert.equal((await staff.post(`/admin/users/${v.userId}/deactivate`).type("form").send({ _csrf: csrf })).status, 403);
  // Admins see everyone.
  const admin = await signIn(otherAdmin.email);
  const all = (await admin.get("/admin/users")).text;
  assert.ok(all.includes(otherEditor.email) && all.includes(v.email));
});


test("requireRole: viewers and editors get 403 on admin pages, admins get in, anonymous visitors go to login", async () => {
  const viewer = await signIn((await addUser("viewer")).email);
  const editor = await signIn((await addUser("editor")).email);
  for (const a of [viewer, editor]) {
    assert.equal((await a.get("/admin")).status, 200);
    for (const p of a === editor ? ["/admin/audit"] : ["/admin/users", "/admin/audit"]) {
      const r = await a.get(p);
      assert.equal(r.status, 403);
      assert.match(r.text, /don't have access/);
    }
    assert.equal((await a.post("/admin/users").type("form").send({})).status, 403);
  }
  const admin = await signIn((await addUser("admin")).email);
  assert.equal((await admin.get("/admin/users")).status, 200);
  const anon = await request(ctx.app).get("/admin/users");
  assert.equal(anon.status, 303);
  assert.equal(anon.headers.location, "/login?next=%2Fadmin%2Fusers");
  // field role has no access to the admin area: the workspace home sends them to the field app,
  // every other admin page answers 403
  const field = await signIn((await addUser("field")).email);
  const fieldHome = await field.get("/admin");
  assert.equal(fieldHome.status, 303);
  assert.equal(fieldHome.headers.location, "/field");
  assert.equal((await field.get("/admin/reports")).status, 403);
});

test("requireLogin / requireRole answer JSON for /api and /field/api paths", () => {
  const run = (mw, req) => {
    const out = {};
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; }, redirect(c, l) { out.status = c; out.location = l; }, render() { out.rendered = true; return this; } };
    mw(req, res, () => { out.next = true; });
    return out;
  };
  assert.deepEqual(run(requireLogin, { originalUrl: "/field/api/entries" }).status, 401);
  assert.equal(run(requireLogin, { originalUrl: "/api/x" }).status, 401);
  assert.equal(run(requireLogin, { originalUrl: "/admin/x?y=1" }).location, "/login?next=%2Fadmin%2Fx%3Fy%3D1");
  assert.equal(run(requireRole("admin"), { originalUrl: "/api/x", user: { role_name: "viewer" } }).status, 403);
  assert.equal(run(requireRole("admin"), { originalUrl: "/admin", user: { role_name: "viewer" } }).rendered, true);
  assert.equal(run(requireRole("admin", "editor"), { originalUrl: "/admin", user: { role_name: "editor" } }).next, true);
});

test("open redirect: next must be a same-site path", async () => {
  for (const bad of ["//evil.test", "https://evil.test/x", "/\\evil.test", "javascript:alert(1)", "evil", "/login", "/mfa/verify"]) {
    assert.equal(safeNext(bad), "/admin", `blocked: ${bad}`);
  }
  assert.equal(safeNext("/admin/audit?page=2"), "/admin/audit?page=2");
  const u = await addUser("admin");
  await signIn(u.email); // enrols MFA first
  // End to end: a malicious next is ignored after sign in.
  const agent = request.agent(ctx.app);
  const res = await postLogin(agent, u.email, PW, { next: "//evil.test" });
  assert.equal(res.status, 303);
  ctx.clock.t += 31000;
  const page = await agent.get("/mfa/verify");
  const done = await agent.post("/mfa/verify").type("form").send({ _csrf: extractToken(page.text), code: code(secrets[u.email]) });
  assert.equal(done.headers.location, "/admin");
  // a good next is honoured
  const a2 = request.agent(ctx.app);
  await postLogin(a2, u.email, PW, { next: "/admin/audit" });
  ctx.clock.t += 31000;
  const p2 = await a2.get("/mfa/verify");
  const d2 = await a2.post("/mfa/verify").type("form").send({ _csrf: extractToken(p2.text), code: code(secrets[u.email]) });
  assert.equal(d2.headers.location, "/admin/audit");
});

// ---------- user administration ----------
test("admin creates a user (invite link shown once when email is off), changes role, deactivates and reactivates; audit rows are written", async () => {
  const admin = await addUser("admin");
  const agent = await signIn(admin.email);
  const token = async () => extractToken((await agent.get("/admin/users")).text);
  const email = uniq("new");
  const roleId = (await ctx.db("role").where({ role_name: "viewer" }).first()).role_id;
  const editorId = (await ctx.db("role").where({ role_name: "editor" }).first()).role_id;

  const bad = await agent.post("/admin/users").type("form").send({ _csrf: await token(), email: "not-an-email", first_name: "A", last_name: "B", role_id: roleId });
  assert.equal(bad.status, 422);

  const created = await agent.post("/admin/users").type("form").send({ _csrf: await token(), email, first_name: "Nia", last_name: "Tester", role_id: roleId });
  assert.equal(created.status, 201);
  // Email is off in tests, so the page shows the one-time invite link instead of a password.
  const link = created.text.match(/class="temp-password invite-link">([^<]+)</)[1].replace(/&amp;/g, "&");
  const row = await ctx.db("staff_user").where({ email }).first();
  assert.match(row.password_hash, /^\$2[aby]\$04\$/); // bcrypt (cost 4 in tests)
  assert.ok(!(await agent.get("/admin/users")).text.includes(link), "link is not shown again");
  // the new user chooses a password from the link
  const temp = "nia chooses a long passphrase";
  const path = link.slice(link.indexOf("/set-password"));
  const setter = request.agent(ctx.app);
  const form = await setter.get(path);
  assert.equal(form.status, 200);
  const inviteToken = new URL(link).searchParams.get("token");
  assert.equal((await setter.post("/set-password").type("form").send({ _csrf: extractToken(form.text), token: inviteToken, new_password: temp, confirm_password: temp })).status, 303);

  const dup = await agent.post("/admin/users").type("form").send({ _csrf: await token(), email: email.toUpperCase(), first_name: "A", last_name: "B", role_id: roleId });
  assert.equal(dup.status, 422);

  // the new user can sign in with the temporary password (then enrols MFA)
  const newbie = request.agent(ctx.app);
  assert.equal((await postLogin(newbie, email, temp)).headers.location, "/mfa/setup");

  assert.equal((await agent.post(`/admin/users/${row.user_id}/role`).type("form").send({ _csrf: await token(), role_id: editorId })).status, 200);
  assert.equal((await ctx.db("staff_user").where({ user_id: row.user_id }).first()).role_id, editorId);

  await agent.post(`/admin/users/${row.user_id}/deactivate`).type("form").send({ _csrf: await token() });
  assert.equal((await ctx.db("staff_user").where({ user_id: row.user_id }).first()).is_active, false);
  const denied = await postLogin(request.agent(ctx.app), email, temp);
  assert.equal(denied.status, 401);
  await agent.post(`/admin/users/${row.user_id}/reactivate`).type("form").send({ _csrf: await token() });
  assert.equal((await ctx.db("staff_user").where({ user_id: row.user_id }).first()).is_active, true);

  const events = (await ctx.db("audit_log").whereRaw("details->>'event' IS NOT NULL").where({ record_id: row.user_id }).select("details")).map((r) => r.details.event);
  for (const e of ["user_created", "role_changed", "user_deactivated", "user_reactivated"]) assert.ok(events.includes(e), `audit has ${e}`);
  assert.ok(!JSON.stringify(await ctx.db("audit_log").select("details")).includes(temp));
});

test("deactivating a user ends their open session at once", async () => {
  const admin = await signIn((await addUser("admin")).email);
  const victim = await addUser("viewer");
  const v = await signIn(victim.email);
  assert.equal((await v.get("/admin")).status, 200);
  const token = extractToken((await admin.get("/admin/users")).text);
  await admin.post(`/admin/users/${victim.userId}/deactivate`).type("form").send({ _csrf: token });
  assert.equal((await v.get("/admin")).status, 303);
});

test("the last active admin can't be deactivated or demoted; a warning shows while there is only one", async () => {
  // Make this test's admin the only active one.
  await ctx.db("staff_user").update({ is_active: false }).whereIn("role_id", ctx.db("role").select("role_id").where({ role_name: "admin" }));
  const solo = await addUser("admin");
  const agent = await signIn(solo.email);
  const page = await agent.get("/admin/users");
  assert.match(page.text, /Only 1 active admin/);
  const token = extractToken(page.text);
  const viewerId = (await ctx.db("role").where({ role_name: "viewer" }).first()).role_id;

  const d = await agent.post(`/admin/users/${solo.userId}/deactivate`).type("form").send({ _csrf: token });
  assert.equal(d.status, 422);
  assert.match(d.text, /at least one active admin/);
  const r = await agent.post(`/admin/users/${solo.userId}/role`).type("form").send({ _csrf: token, role_id: viewerId });
  assert.equal(r.status, 422);
  const me = await ctx.db("staff_user").where({ user_id: solo.userId }).first();
  assert.equal(me.is_active, true);
  assert.equal(me.role_id, (await ctx.db("role").where({ role_name: "admin" }).first()).role_id);

  // With a second admin, demoting the first is allowed (and the warning disappears).
  const second = await addUser("admin");
  assert.doesNotMatch((await agent.get("/admin/users")).text, /Only \d active admin/);
  const ok = await agent.post(`/admin/users/${second.userId}/deactivate`).type("form").send({ _csrf: token });
  assert.equal(ok.status, 200);
  assert.equal((await agent.post(`/admin/users/${second.userId}/reactivate`).type("form").send({ _csrf: token })).status, 200);
});

test("admin resets another user's MFA; that user must enrol again", async () => {
  const admin = await signIn((await addUser("admin")).email);
  const u = await addUser("viewer");
  await signIn(u.email);
  assert.equal((await ctx.db("staff_user").where({ user_id: u.userId }).first()).mfa_enabled, true);
  const token = extractToken((await admin.get("/admin/users")).text);
  const res = await admin.post(`/admin/users/${u.userId}/reset-mfa`).type("form").send({ _csrf: token });
  assert.equal(res.status, 200);
  const row = await ctx.db("staff_user").where({ user_id: u.userId }).first();
  assert.equal(row.mfa_enabled, false);
  assert.equal(row.mfa_secret, null);
  const again = await postLogin(request.agent(ctx.app), u.email, PW);
  assert.equal(again.headers.location, "/mfa/setup");
  assert.ok((await ctx.db("audit_log").where({ record_id: u.userId }).whereRaw("details->>'event' = 'mfa_reset'")).length === 1);
});

test("admin can issue a new temporary password; old password stops working", async () => {
  const admin = await signIn((await addUser("admin")).email);
  const u = await addUser("viewer");
  const token = extractToken((await admin.get("/admin/users")).text);
  const res = await admin.post(`/admin/users/${u.userId}/reset-password`).type("form").send({ _csrf: token });
  assert.equal(res.status, 200);
  const temp = res.text.match(/class="temp-password">([^<]+)</)[1];
  assert.equal((await postLogin(request.agent(ctx.app), u.email, PW)).status, 401);
  assert.equal((await postLogin(request.agent(ctx.app), u.email, temp)).status, 303);
});

test("change own password: needs the current password, enforces the rules, signs out other sessions", async () => {
  const u = await addUser("viewer");
  const a = await signIn(u.email);
  const other = await signIn(u.email);
  const token = extractToken((await a.get("/account/password")).text);
  const send = (body) => a.post("/account/password").type("form").send({ _csrf: token, ...body });
  assert.equal((await send({ current_password: "nope nope nope", new_password: "a brand new passphrase", confirm_password: "a brand new passphrase" })).status, 401);
  assert.equal((await send({ current_password: PW, new_password: "short", confirm_password: "short" })).status, 422);
  assert.equal((await send({ current_password: PW, new_password: "password1234", confirm_password: "password1234" })).status, 422);
  assert.equal((await send({ current_password: PW, new_password: "a brand new passphrase", confirm_password: "different one entirely" })).status, 422);
  const ok = await send({ current_password: PW, new_password: "a brand new passphrase", confirm_password: "a brand new passphrase" });
  assert.equal(ok.status, 200);
  assert.match(ok.text, /password was changed/);
  assert.equal((await a.get("/admin")).status, 200, "this session stays signed in");
  assert.equal((await other.get("/admin")).status, 303, "other sessions are ended");
  assert.equal((await postLogin(request.agent(ctx.app), u.email, PW)).status, 401);
  assert.equal((await postLogin(request.agent(ctx.app), u.email, "a brand new passphrase")).status, 303);
  assert.ok((await ctx.db("audit_log").where({ user_id: u.userId }).whereRaw("details->>'event' = 'password_changed'")).length === 1);
});

// ---------- audit page ----------
test("audit log page: admin only, newest first, 50 per page", async () => {
  const admin = await signIn((await addUser("admin")).email);
  const rows = Array.from({ length: 120 }, (_, i) => ({ action: "update", table_name: "staff_user", record_id: 1, details: JSON.stringify({ event: "bulk", i }) }));
  await ctx.db("audit_log").insert(rows);
  const p1 = await admin.get("/admin/audit");
  assert.equal(p1.status, 200);
  assert.equal((p1.text.match(/<tr>/g) || []).length, 51, "50 rows plus the header row");
  assert.match(p1.text, /<a class="pager__step" href="\/admin\/audit\?page=2" rel="next">/);
  assert.match(p1.text, /<a class="pager__num" href="\/admin\/audit\?page=1" aria-current="page">/);
  const total = Number((await ctx.db("audit_log").count({ n: "*" }).first()).n);
  const last = await admin.get(`/admin/audit?page=${Math.ceil(total / 50)}`);
  assert.equal(last.status, 200);
  assert.doesNotMatch(last.text, /rel="next"/);
  const past = await admin.get(`/admin/audit?page=${Math.ceil(total / 50) + 5}`);
  assert.equal((past.text.match(/<tr>/g) || []).length, (last.text.match(/<tr>/g) || []).length, "a page past the end shows the last page");
  const viewer = await signIn((await addUser("viewer")).email);
  assert.equal((await viewer.get("/admin/audit")).status, 403);
});

// ---------- bootstrap script ----------
test("create-admin refuses duplicate emails and weak passwords, never stores plain text", async () => {
  const email = uniq("boot");
  const id = await createAdmin({ db: ctx.db, email, firstName: "First", lastName: "Admin", password: "a long boot passphrase", cost: 4 });
  const row = await ctx.db("staff_user as u").join("role as r", "r.role_id", "u.role_id").where("u.user_id", id).first();
  assert.equal(row.role_name, "admin");
  assert.ok(!row.password_hash.includes("passphrase"));
  await assert.rejects(createAdmin({ db: ctx.db, email: email.toUpperCase(), firstName: "A", lastName: "B", password: "another long passphrase", cost: 4 }), /already exists/);
  await assert.rejects(createAdmin({ db: ctx.db, email: uniq("w"), firstName: "A", lastName: "B", password: "short", cost: 4 }), /at least 12/);
  const u = await signIn(email, "a long boot passphrase");
  assert.equal((await u.get("/admin/users")).status, 200);
});

// ---------- publish rights (role.can_publish) ----------
test("requirePublish: admin and editor may publish; viewer and field get 403; anonymous goes to login", async () => {
  const run = (req) => {
    const out = {};
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; }, redirect(c, l) { out.status = c; out.location = l; }, render(v) { out.rendered = v; return this; } };
    requirePublish(req, res, () => { out.next = true; });
    return out;
  };
  // The rule comes from the role table, exactly as loadUser reads it.
  const roles = Object.fromEntries((await ctx.db("role").select("role_name", "can_publish")).map((r) => [r.role_name, r.can_publish]));
  assert.deepEqual(roles, { admin: true, editor: true, viewer: false, field: false });
  for (const [role_name, can_publish] of Object.entries(roles)) {
    const out = run({ originalUrl: "/admin/stories/1/publish", user: { role_name, can_publish } });
    if (can_publish) assert.equal(out.next, true, `${role_name} may publish`);
    else {
      assert.equal(out.status, 403, `${role_name} may not publish`);
      assert.equal(out.rendered, "errors/403");
    }
  }
  assert.equal(run({ originalUrl: "/api/publish", user: { role_name: "viewer", can_publish: false } }).body.error, "Not allowed");
  assert.equal(run({ originalUrl: "/admin/stories/1/publish" }).location, "/login?next=%2Fadmin%2Fstories%2F1%2Fpublish");
  // Only a real true counts: a missing flag is not permission.
  assert.equal(run({ originalUrl: "/admin/x", user: { role_name: "editor" } }).status, 403);
});

// ---------- grader accounts script ----------
test("create-grader-accounts: one login per role with its own pre-enrolled MFA key that several TAs can share", async () => {
  const opts = { db: ctx.db, mfaKey: ctx.config.mfaKey, password: PW, domain: "grader.test", cost: 4 };
  const rows = await createGraderAccounts(opts);
  assert.deepEqual(rows.map((r) => r.role), ["admin", "editor", "viewer", "field"]);
  assert.equal(new Set(rows.map((r) => r.secret)).size, 4, "each account has its own key");
  const byRole = Object.fromEntries(rows.map((r) => [r.role, r]));
  for (const r of rows) {
    const u = await ctx.db("staff_user as u").join("role as r", "r.role_id", "u.role_id").where("u.user_id", r.userId).first();
    assert.equal(u.role_name, r.role);
    assert.equal(u.email, `grader-${r.role}@grader.test`);
    assert.equal(u.mfa_enabled, true);
    assert.equal(u.is_active, true);
    assert.ok(!u.mfa_secret.includes(r.secret), "key is stored encrypted");
    assert.ok(!u.password_hash.includes(PW));
    assert.match(r.otpauthUri, /^otpauth:\/\/totp\//);
  }

  // Password goes straight to the code step (no first-time setup page), and the key works.
  const ta = async (role, secret = byRole[role].secret) => {
    const agent = request.agent(ctx.app);
    const res = await postLogin(agent, byRole[role].email, PW);
    assert.equal(res.headers.location, "/mfa/verify");
    ctx.clock.t += 31000;
    const page = await agent.get("/mfa/verify");
    const done = await agent.post("/mfa/verify").type("form").send({ _csrf: extractToken(page.text), code: generateSync({ secret, epoch: ctx.clock.t / 1000 }) });
    return { agent, done };
  };
  const ta1 = await ta("admin");
  assert.equal(ta1.done.status, 303);
  assert.equal((await ta1.agent.get("/admin/users")).status, 200);
  // A second TA with the same key on their own phone signs in too: nobody is locked out.
  const ta2 = await ta("admin");
  assert.equal(ta2.done.status, 303);
  // Roles behave as normal for grader accounts.
  const viewer = await ta("viewer");
  assert.equal((await viewer.agent.get("/admin")).status, 200);
  assert.equal((await viewer.agent.get("/admin/users")).status, 403);
  const field = await ta("field");
  assert.equal((await field.agent.get("/admin/users")).status, 403);
  // One account's key doesn't open another account.
  assert.equal((await ta("editor", byRole.viewer.secret)).done.status, 401);

  // Running it again resets everything: old sessions end, the old key stops working.
  const again = await createGraderAccounts({ ...opts, password: "a different long passphrase" });
  assert.deepEqual(again.map((r) => r.userId), rows.map((r) => r.userId), "same rows are reused, not duplicated");
  assert.equal((await ta1.agent.get("/admin/users")).status, 303, "old session ended");
  assert.equal((await postLogin(request.agent(ctx.app), byRole.admin.email, PW)).status, 401, "old password stops working");

  // Audit trail says what happened, never the password or key.
  const logs = await ctx.db("audit_log").whereIn("record_id", rows.map((r) => r.userId)).whereRaw("details->>'event' = 'grader_account_reset'");
  assert.equal(logs.length, 8);
  for (const l of logs) for (const r of [...rows, ...again]) assert.ok(!JSON.stringify(l.details).includes(r.secret));

  // Refuses weak passwords and a missing key, and changes nothing when it does.
  await assert.rejects(createGraderAccounts({ ...opts, password: "short" }), /at least 12/);
  await assert.rejects(createGraderAccounts({ ...opts, mfaKey: undefined }), /MFA key is missing/);
});

// ---------- grader accounts without two-step sign in (D-069) ----------
test("create-grader-accounts --no-mfa: the 4 grader logins sign in with the password only; nobody else skips MFA", async () => {
  const domain = ctx.config.graderEmailDomain; // srca.example unless GRADER_EMAIL_DOMAIN is set
  const rows = await createGraderAccounts({ db: ctx.db, password: PW, domain, cost: 4, withMfa: false });
  for (const r of rows) {
    const u = await ctx.db("staff_user").where({ user_id: r.userId }).first();
    assert.equal(u.mfa_enabled, false);
    assert.equal(u.mfa_secret, null);
    assert.equal(r.secret, null);
  }
  const byRole = Object.fromEntries(rows.map((r) => [r.role, r]));

  // Password alone signs in and lands where the role belongs.
  const admin = request.agent(ctx.app);
  const res = await postLogin(admin, byRole.admin.email, PW);
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, "/admin");
  assert.equal((await admin.get("/admin/users")).status, 200);
  const field = request.agent(ctx.app);
  assert.equal((await postLogin(field, byRole.field.email, PW)).headers.location, "/field");
  assert.equal((await field.get("/admin/users")).status, 403, "roles still apply");

  // A wrong password still fails, and the sign-in is audited as exempt.
  assert.equal((await postLogin(request.agent(ctx.app), byRole.editor.email, "wrong password here")).status, 401);
  const exempt = await ctx.db("audit_log").where({ record_id: byRole.admin.userId }).whereRaw("details->>'event' = 'login_success_mfa_exempt'");
  assert.ok(exempt.length >= 1);

  // Any other account with MFA off still goes to the setup step, even on the same domain.
  const role = await ctx.db("role").where({ role_name: "admin" }).first("role_id");
  const hash = await require("bcryptjs").hash(PW, 4);
  await ctx.db("staff_user").insert({ email: `someone@${domain}`, first_name: "Not", last_name: "Grader", role_id: role.role_id, password_hash: hash, is_active: true });
  assert.equal((await postLogin(request.agent(ctx.app), `someone@${domain}`, PW)).headers.location, "/mfa/setup");

  // --disable switches them off and ends their sessions.
  assert.equal(await disableGraderAccounts({ db: ctx.db, domain }), 4);
  assert.equal((await admin.get("/admin/users")).status, 303, "session ended");
  assert.equal((await postLogin(request.agent(ctx.app), byRole.admin.email, PW)).status, 401, "disabled account can't sign in");
});
