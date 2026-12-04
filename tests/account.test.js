"use strict";

// Account page (src/routes/account.js): the name box links to it, every setting saves to the
// database (staff_preference, db/migrations/003), display settings reach every staff page, the
// assignment email can be switched off, and the page still works before the migration runs.

const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { generateSync, generateSecret } = require("otplib");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp, extractToken } = require("./helpers/app");
const { createPasswords } = require("../src/services/passwords");
const { createMfa } = require("../src/services/mfa");
const { createAccountSettings } = require("../src/services/accountSettings");

let testDb;
let ctx;
const creds = {};

test.before(async () => {
  testDb = await startTestDatabase();
  ctx = makeTestApp(testDb.env, { bcryptCost: 4 });
  const db = ctx.db;
  const passwords = createPasswords({ cost: 4 });
  const mfa = createMfa({ key: ctx.config.mfaKey, db });
  for (const roleName of ["admin", "viewer", "field"]) {
    const role = await db("role").where({ role_name: roleName }).first("role_id");
    const secret = generateSecret();
    const email = `${roleName}-account@example.test`;
    const [u] = await db("staff_user").insert({
      email, first_name: roleName, last_name: "Tester", role_id: role.role_id,
      password_hash: await passwords.hash("a long passphrase 123"), mfa_enabled: true,
    }).returning("user_id");
    await db("staff_user").where({ user_id: u.user_id }).update({ mfa_secret: mfa.encrypt(secret, u.user_id) });
    creds[roleName] = { email, password: "a long passphrase 123", secret, userId: u.user_id };
  }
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
  const done = await agent.post("/mfa/verify").type("form").send({ _csrf: extractToken(mp.text), code: generateSync({ secret: c.secret, epoch: ctx.clock.t / 1000 }) });
  assert.equal(done.status, 303);
  return agent;
}

const post = async (agent, url, body) => {
  const page = await agent.get("/account");
  return agent.post(url).type("form").send({ _csrf: extractToken(page.text), ...body });
};

test("the name box in the staff menu opens the Account page, for every role", async () => {
  for (const role of ["admin", "viewer", "field"]) {
    const agent = await signIn(creds[role]);
    const home = (await agent.get(role === "field" ? "/account/password" : "/admin")).text;
    assert.match(home, /<a class="staff-profile" href="\/account"/, role);
    const page = await agent.get("/account");
    assert.equal(page.status, 200, role);
    assert.match(page.text, /Your account/);
    assert.match(page.text, /href="\/account\/password"/, "change password");
    assert.equal(page.text.includes('href="/admin/help"'), role !== "field", "help link for CRM roles");
  }
  assert.equal((await request(ctx.app).get("/account")).status, 303, "signed out: sent to sign in");
});

test("profile, display and notification settings save to the database and apply to staff pages", async () => {
  const agent = await signIn(creds.viewer);
  const id = creds.viewer.userId;
  assert.equal((await post(agent, "/account/profile", { first_name: "Vera", last_name: "Viewer", phone: "+677 123 4567" })).status, 303);
  assert.deepEqual(await ctx.db("staff_user").where({ user_id: id }).first("first_name", "last_name"), { first_name: "Vera", last_name: "Viewer" });
  assert.equal((await ctx.db("staff_preference").where({ user_id: id }).first()).phone, "+677 123 4567");
  assert.equal((await post(agent, "/account/profile", { first_name: "", last_name: "Viewer" })).status, 422);
  assert.equal((await post(agent, "/account/profile", { first_name: "Vera", last_name: "Viewer", phone: "<script>" })).status, 422);

  assert.equal((await post(agent, "/account/display", { text_size: "larger", theme: "dark", language: "en" })).status, 303);
  const row = await ctx.db("staff_preference").where({ user_id: id }).first();
  assert.deepEqual([row.text_size, row.theme, row.language], ["larger", "dark", "en"]);
  assert.match((await agent.get("/admin")).text, /<html lang="en" class="text-larger theme-dark">/);
  assert.doesNotMatch((await agent.get("/")).text, /theme-dark/, "the public site is not changed");
  await post(agent, "/account/display", { text_size: "huge", theme: "neon", language: "xx" });
  assert.deepEqual(Object.values(await ctx.db("staff_preference").where({ user_id: id }).first("text_size", "theme", "language")), [null, null, null], "unknown values mean default");

  await post(agent, "/account/notifications", {});
  const settings = createAccountSettings({ db: ctx.db });
  assert.equal(await settings.wantsAssignedEmail(id), false);
  await post(agent, "/account/notifications", { notify_assigned: "1" });
  assert.equal(await settings.wantsAssignedEmail(id), true);
  assert.ok(await ctx.db("audit_log").where({ user_id: id }).whereRaw("details->>'event' = 'display_settings_changed'").first());
});

test("sign out other devices ends the user's other sessions and keeps this one", async () => {
  const one = await signIn(creds.admin);
  const two = await signIn(creds.admin);
  assert.equal((await two.get("/account")).status, 200);
  assert.equal((await post(one, "/account/sessions/sign-out-others", {})).status, 303);
  assert.equal((await one.get("/account")).status, 200, "this device stays signed in");
  assert.equal((await two.get("/account")).status, 303, "the other one is signed out");
});

test("resetting two-step needs the password, then signs out and asks for a new authenticator", async () => {
  const agent = await signIn(creds.field);
  assert.equal((await post(agent, "/account/mfa/reset", { current_password: "wrong" })).status, 401);
  const ok = await post(agent, "/account/mfa/reset", { current_password: creds.field.password });
  assert.equal(ok.status, 303);
  assert.equal((await ctx.db("staff_user").where({ user_id: creds.field.userId }).first("mfa_enabled")).mfa_enabled, false);
  assert.equal((await agent.get("/account")).status, 303, "signed out");
});

test("a profile photo is a WebP seen by signed-in staff only, and can be removed", async () => {
  const agent = await signIn(creds.admin);
  const page = await agent.get("/account");
  const csrf = page.text.match(/data-account-photo data-csrf="([^"]+)"/)[1];
  // Smallest valid lossless WebP (1x1).
  const webp = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");
  assert.equal((await agent.post("/account/photo").set("content-type", "image/webp").set("x-csrf-token", csrf).send(Buffer.from("not a photo"))).status, 400);
  const up = await agent.post("/account/photo").set("content-type", "image/webp").set("x-csrf-token", csrf).send(webp);
  assert.equal(up.status, 200, up.text);
  const url = `/account/photo/${creds.admin.userId}.webp`;
  assert.equal((await agent.get(url)).status, 200);
  assert.equal((await request(ctx.app).get(url)).status, 303, "not public");
  assert.match((await agent.get("/admin")).text, /<img class="staff-profile__avatar" src="\/account\/photo\//);
  await post(agent, "/account/photo/remove", {});
  assert.equal((await agent.get(url)).status, 404);
});

test("before the migration runs, pages still load and the Account page says settings can't be saved", async () => {
  const admin = await testDb.adminClient(); // the app login can't rename tables
  await admin.query("ALTER TABLE staff_preference RENAME TO staff_preference_hidden");
  try {
    const agent = await signIn(creds.viewer);
    assert.equal((await agent.get("/admin")).status, 200);
    const page = await agent.get("/account");
    assert.match(page.text, /Settings can't be saved yet/);
    assert.equal((await post(agent, "/account/display", { theme: "dark" })).status, 503);
  } finally {
    await admin.query("ALTER TABLE staff_preference_hidden RENAME TO staff_preference");
    await admin.end();
  }
});
