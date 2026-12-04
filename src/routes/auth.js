// Staff sign-in (P-02), TOTP second step (P-03), sign-out, "change my password", and the public
// "choose your password" page that new staff reach from their invite email (/set-password).
//
// Sign-in has two stages so a password alone never gives access:
//   1. POST /login checks email + password. On success the session id is replaced and holds only
//      `pending = { userId, at, next }` (valid 10 minutes). Staff pages ignore a pending session.
//   2. /mfa/verify (MFA already on) or /mfa/setup (first time) checks the 6-digit code. Only then
//      is the session id replaced AGAIN and `userId` + `mfaOk` stored: fully signed in.
// Failures give one generic message so the page doesn't reveal which emails have accounts.
//
// ONE EXCEPTION (team decision 12-03, D-069): the four INTEX grader logins
// (grader-admin|editor|viewer|field@<GRADER_EMAIL_DOMAIN>, made by scripts/create-grader-accounts.js --no-mfa)
// sign in with the password only, so TAs and judges can grade without an authenticator app
// (Prof Anderson allowed a simple grader login). WHY this is limited: only those exact 4 addresses on a
// reserved domain that can never receive mail, only while the account has MFA switched off, the same
// login rate limits apply, every such sign-in is audited as "login_success_mfa_exempt", and
// `create-grader-accounts.js --disable` switches the accounts off after grading.
"use strict";

const express = require("express");
const { audit } = require("../services/audit");
const { checkPassword } = require("../services/passwords");
const { normalizeEmail } = require("../services/users");
const { requireLogin, requireCsrf, safeNext } = require("../middleware/auth");

const PENDING_MS = 10 * 60 * 1000;
const GENERIC = "That email and password don't match an active account. Check them and try again.";

const regenerate = (req) => new Promise((resolve, reject) => req.session.regenerate((e) => (e ? reject(e) : resolve())));
const destroy = (req) => new Promise((resolve) => (req.session ? req.session.destroy(() => resolve()) : resolve()));
const save = (req) => new Promise((resolve, reject) => req.session.save((e) => (e ? reject(e) : resolve())));
// Where each role lands after sign in: field staff go straight to the field app, everyone else
// to the CRM workspace. A ?next= link is only kept if that role can actually open it, so a field
// worker who follows an old /admin link still ends up in the field app instead of on a 403 page.
const defaultHome = (user) => (user.role_name === "field" ? "/field" : "/admin");
const isUnder = (path, base) => path === base || path.startsWith(base + "/") || path.startsWith(base + "?");
const GRADER_ROLES = ["admin", "editor", "viewer", "field"];
function isGraderMfaExempt(user, domain) {
  if (!user || user.mfa_enabled || !domain) return false;
  const email = String(user.email || "").toLowerCase();
  return GRADER_ROLES.some((role) => email === `grader-${role}@${domain}`);
}
function landingFor(user, next) {
  if (!next) return defaultHome(user);
  if (user.role_name === "field") return isUnder(next, "/field") || isUnder(next, "/account") ? next : "/field";
  if (user.role_name === "viewer" && isUnder(next, "/field")) return "/admin"; // viewers can't use the field app
  return next;
}

function createAuthRouter({ db, config, csrf, users, passwords, mfa, mailer, inviteLinks }) {
  const router = express.Router();
  const { createRateLimiter } = require("../middleware/rateLimit");
  const ipLimiter = createRateLimiter(config.loginRateLimit);
  const accountLimiter = createRateLimiter(config.loginAccountRateLimit);
  const mfaLimiter = createRateLimiter(config.loginAccountRateLimit);
  const checkCsrf = requireCsrf(csrf);

  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  const tooMany = (res) => {
    res.set("Retry-After", "900");
    return res.status(429).render("errors/too-many-attempts", { title: "Too many attempts", pageClass: "page-error" });
  };

  // The user who has passed the password step, or null (the caller then sends them to /login).
  async function pendingUser(req) {
    const p = req.session?.pending;
    if (!p || Date.now() - p.at > PENDING_MS) return null;
    const u = await users.findById(p.userId);
    return u && u.is_active ? u : null;
  }

  // Second step done: swap in a fresh session id and mark the session fully signed in.
  async function completeLogin(req, res, user, event = "login_success") {
    const next = landingFor(user, safeNext(req.session.pending?.next, ""));
    await regenerate(req);
    req.session.userId = user.user_id;
    req.session.mfaOk = true;
    req.session.createdAt = Date.now(); // basis of the 12 hour absolute limit
    await db.transaction(async (trx) => {
      await trx("staff_user").where({ user_id: user.user_id }).update({ last_login_at: new Date() });
      await audit(trx, { userId: user.user_id, action: "login", recordId: user.user_id, details: { event } });
    });
    await save(req);
    res.redirect(303, next);
  }

  // ---------- password step ----------
  const renderLogin = (res, { status = 200, next = "", email = "", error = null, notice = null }) =>
    res.status(status).render("auth/login", { title: "Staff sign in", pageClass: "page-auth", next, email, error, notice });

  router.get("/login", (req, res) => {
    const next = safeNext(req.query.next, "");
    if (req.user) return res.redirect(303, landingFor(req.user, next));
    // ?set=1 comes from /set-password: a fixed message, nothing from the URL is echoed.
    renderLogin(res, { next, notice: req.query.set === "1" ? "Your password is set. Sign in below; the first time, you'll set up two-step sign in." : null });
  });

  router.post("/login", checkCsrf, async (req, res) => {
    const email = normalizeEmail(req.body.email).slice(0, 254);
    const password = typeof req.body.password === "string" ? req.body.password.slice(0, 200) : "";
    const next = safeNext(req.body.next, "");
    if (ipLimiter.isLimited(req.ip) || accountLimiter.isLimited(email)) return tooMany(res);

    const user = email ? await users.findByEmail(email) : null;
    // Always run one bcrypt comparison, even for unknown or inactive accounts, so timing is the same.
    const ok = user && user.is_active ? await passwords.verify(password, user.password_hash) : await passwords.verifyDummy(password);
    if (!ok) {
      ipLimiter.record(req.ip);
      accountLimiter.record(email);
      // The audit row never holds the email or password the visitor typed.
      await audit(db, { userId: user?.user_id ?? null, action: "login", recordId: user?.user_id ?? null, details: { event: "login_failed", reason: !user ? "unknown_email" : !user.is_active ? "inactive" : "bad_password" } });
      return renderLogin(res, { status: 401, next, email, error: GENERIC });
    }

    await regenerate(req); // new session id: an id planted before sign-in is useless afterwards
    req.session.pending = { userId: user.user_id, at: Date.now(), next };
    // Grader logins skip the code step (see the note at the top of this file).
    if (isGraderMfaExempt(user, config.graderEmailDomain)) return completeLogin(req, res, user, "login_success_mfa_exempt");
    await save(req);
    res.redirect(303, user.mfa_enabled ? "/mfa/verify" : "/mfa/setup");
  });

  // ---------- code step (MFA already enabled) ----------
  const renderVerify = (res, { status = 200, error = null }) =>
    res.status(status).render("auth/mfa-verify", { title: "Enter your code", pageClass: "page-auth", error });

  router.get("/mfa/verify", async (req, res) => {
    const user = await pendingUser(req);
    if (!user) return res.redirect(303, "/login");
    if (!user.mfa_enabled) return res.redirect(303, "/mfa/setup");
    renderVerify(res, {});
  });

  router.post("/mfa/verify", checkCsrf, async (req, res) => {
    const user = await pendingUser(req);
    if (!user) return res.redirect(303, "/login");
    if (!user.mfa_enabled) return res.redirect(303, "/mfa/setup");
    const key = `mfa:${user.user_id}`;
    if (mfaLimiter.isLimited(key)) return tooMany(res);
    const good = await mfa.verify({ secret: mfa.decrypt(user.mfa_secret, user.user_id), code: req.body.code, userId: user.user_id });
    if (!good) {
      mfaLimiter.record(key);
      await audit(db, { userId: user.user_id, action: "login", recordId: user.user_id, details: { event: "mfa_failed" } });
      return renderVerify(res, { status: 401, error: "That code didn't work. Codes change every 30 seconds and can only be used once. Enter the newest one." });
    }
    await completeLogin(req, res, user);
  });

  // ---------- first-time MFA enrolment ----------
  async function renderSetup(res, user, { status = 200, error = null } = {}) {
    const secret = mfa.decrypt(user.mfa_secret, user.user_id);
    const qr = await mfa.qrDataUrl(mfa.otpauthUri(secret, user.email));
    res.status(status).render("auth/mfa-setup", { title: "Set up two-step sign in", pageClass: "page-auth", error, qr, secretText: secret.match(/.{1,4}/g).join(" ") });
  }

  router.get("/mfa/setup", async (req, res) => {
    let user = await pendingUser(req);
    if (!user) return res.redirect(303, "/login");
    if (user.mfa_enabled) return res.redirect(303, "/mfa/verify");
    if (!user.mfa_secret) {
      // The secret is saved (encrypted) right away so a page refresh shows the same QR code.
      await db("staff_user").where({ user_id: user.user_id, mfa_enabled: false }).whereNull("mfa_secret").update({ mfa_secret: mfa.encrypt(mfa.newSecret(), user.user_id) });
      user = await users.findById(user.user_id);
    }
    await renderSetup(res, user);
  });

  router.post("/mfa/setup", checkCsrf, async (req, res) => {
    const user = await pendingUser(req);
    if (!user) return res.redirect(303, "/login");
    if (user.mfa_enabled || !user.mfa_secret) return res.redirect(303, "/mfa/setup");
    const key = `mfa:${user.user_id}`;
    if (mfaLimiter.isLimited(key)) return tooMany(res);
    const good = await mfa.verify({ secret: mfa.decrypt(user.mfa_secret, user.user_id), code: req.body.code, userId: user.user_id });
    if (!good) {
      mfaLimiter.record(key);
      return renderSetup(res, user, { status: 401, error: "That code didn't match. Check the code in your authenticator app and try again." });
    }
    await db.transaction(async (trx) => {
      await trx("staff_user").where({ user_id: user.user_id }).update({ mfa_enabled: true });
      await audit(trx, { userId: user.user_id, action: "update", recordId: user.user_id, details: { event: "mfa_enabled" } });
    });
    mailer.notifyStaff(user.user_id, "mfa_enabled"); // background; never blocks sign in
    await completeLogin(req, res, user);
  });

  // ---------- sign out ----------
  router.post("/logout", checkCsrf, async (req, res) => {
    if (req.user) await audit(db, { userId: req.user.user_id, action: "login", recordId: req.user.user_id, details: { event: "logout" } });
    await destroy(req);
    res.clearCookie("srca_sid", { path: "/" });
    res.redirect(303, "/login");
  });

  // ---------- change my own password ----------
  const renderPassword = (res, { status = 200, error = null, done = false }) =>
    res.status(status).render("account/password", { title: "Change password", pageClass: "page-auth", error, done });

  router.get("/account/password", requireLogin, (req, res) => renderPassword(res, {}));

  router.post("/account/password", requireLogin, checkCsrf, async (req, res) => {
    const key = `pw:${req.user.user_id}`;
    if (accountLimiter.isLimited(key)) return tooMany(res);
    const { current_password: current = "", new_password: next = "", confirm_password: confirm = "" } = req.body;
    const row = await users.findById(req.user.user_id);
    if (typeof current !== "string" || !(await passwords.verify(current, row.password_hash))) {
      accountLimiter.record(key);
      return renderPassword(res, { status: 401, error: "Your current password is not correct." });
    }
    const problem = checkPassword(next, { email: row.email });
    if (problem) return renderPassword(res, { status: 422, error: problem });
    if (next !== confirm) return renderPassword(res, { status: 422, error: "The two new passwords don't match." });
    await users.changeOwnPassword(req.user.user_id, next, req.sessionID);
    mailer.notifyStaff(req.user.user_id, "password_changed");
    renderPassword(res, { done: true });
  });

  // ---------- choose a password from an invite link (public, not signed in) ----------
  // The token comes from the invite email (src/services/inviteLinks.js). Every failure shows the
  // same friendly page, so the page doesn't reveal whether a user id exists. A good password does
  // NOT sign the user in: they go to /login and do the normal password + two-step sign in, which
  // also makes a brand new user set up MFA. The IP limiter (same settings as /login) slows down
  // anyone guessing tokens; a guess would also need to forge an HMAC, so this is belt and braces.
  const INVITE_BAD = "This link is not valid any more. It may have been used already, or it expired (links last 72 hours). Ask an administrator to send a new invite.";
  const setPasswordLimiter = createRateLimiter(config.loginRateLimit);
  const renderSetPassword = (res, { status = 200, token = "", email = "", error = null, bad = false }) =>
    res.status(status).render("auth/set-password", { title: "Choose your password", pageClass: "page-auth", token, email, error, bad });

  // Returns the active user the token belongs to, or a reason it can't be used.
  async function inviteUser(token) {
    const parsed = inviteLinks.parse(token);
    if (!parsed) return { problem: "invalid" };
    const user = await users.findById(parsed.userId);
    if (!user || !user.is_active) return { problem: "invalid" };
    const result = inviteLinks.verify(parsed, user);
    return result === "ok" ? { user } : { problem: result };
  }

  router.get("/set-password", async (req, res) => {
    const token = typeof req.query.token === "string" ? req.query.token : "";
    const { user } = await inviteUser(token);
    if (!user) return renderSetPassword(res, { status: 410, bad: true, error: INVITE_BAD });
    renderSetPassword(res, { token, email: user.email });
  });

  router.post("/set-password", checkCsrf, async (req, res) => {
    if (setPasswordLimiter.isLimited(req.ip)) return tooMany(res);
    const { token = "", new_password: next = "", confirm_password: confirm = "" } = req.body;
    const { user } = await inviteUser(typeof token === "string" ? token : "");
    if (!user) {
      setPasswordLimiter.record(req.ip);
      return renderSetPassword(res, { status: 410, bad: true, error: INVITE_BAD });
    }
    const problem = checkPassword(next, { email: user.email });
    if (problem) return renderSetPassword(res, { status: 422, token, email: user.email, error: problem });
    if (next !== confirm) return renderSetPassword(res, { status: 422, token, email: user.email, error: "The two passwords don't match." });
    // Changing password_hash is what makes the link single use (the HMAC covers the old hash).
    if (!(await users.setPasswordFromInvite(user.user_id, user.password_hash, next))) {
      return renderSetPassword(res, { status: 410, bad: true, error: INVITE_BAD });
    }
    mailer.notifyStaff(user.user_id, "password_changed"); // background security notice, same as change-password
    res.redirect(303, "/login?set=1");
  });

  return router;
}

module.exports = { createAuthRouter, landingFor };
