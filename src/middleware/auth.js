// Staff sign-in plumbing. CONTRACT used by other route files (e.g. the field app):
//   loadUser            sets req.user and res.locals.user = { user_id, email, first_name, last_name, role_name, can_publish }
//                       (or leaves them undefined when nobody is fully signed in)
//   requireLogin        pages: redirect to /login?next=...; paths under /api or /field/api: 401 JSON
//   requireRole(...n)   403 (page or JSON) unless req.user.role_name is one of the names
//   requirePublish      403 (page or JSON) unless the user's role has role.can_publish = true.
//                       Put it on EVERY route that makes content public (publish a story, page,
//                       program or photo), not just on the button that leads there.
// Mount order in app.js: session -> loadUser -> routes.
"use strict";

const express = require("express");
const session = require("express-session");
const { KnexSessionStore } = require("../services/sessionStore");

const SESSION_COOKIE = "srca_sid";

// express-session does the cookie signing and id handling; the store keeps data in PostgreSQL.
function createSession({ config, db }) {
  const store = new KnexSessionStore({ db, defaultTtlMs: config.sessionIdleMs });
  const middleware = session({
    name: SESSION_COOKIE,
    secret: config.sessionSecret,
    store,
    resave: false,
    saveUninitialized: false, // visitors who never sign in get no cookie and no database row
    rolling: true, // every request pushes the idle timeout out again (sliding window)
    cookie: { httpOnly: true, sameSite: "lax", secure: config.isProduction, maxAge: config.sessionIdleMs },
  });
  return { middleware, store };
}

const wantsJson = (req) => /^\/(api|field\/api)(\/|$)/.test(req.originalUrl.split("?")[0]);

// Only same-site paths: "/admin/users?x=1" is fine, "//evil.test", "https://evil.test" and
// "/\evil.test" are not (open-redirect protection). Falls back to `fallback`.
function safeNext(value, fallback = "/admin") {
  if (typeof value !== "string" || value.length > 300 || !value.startsWith("/")) return fallback;
  if (value.startsWith("//") || value.includes("\\") || /[\x00-\x1f\x7f]/.test(value)) return fallback;
  try {
    const u = new URL(value, "http://same-site.invalid");
    if (u.origin !== "http://same-site.invalid") return fallback;
    if (u.pathname === "/login" || u.pathname.startsWith("/mfa/")) return fallback;
    return u.pathname + u.search;
  } catch {
    return fallback;
  }
}

// Reads the database and settings the app registered with app.set("db"/"config") in app.js, so the
// other route files can simply `app.use(loadUser)`.
async function loadUser(req, res, next) {
  try {
    const s = req.session;
    if (!s || !s.userId || !s.mfaOk) return next();
    const db = req.app.get("db");
    const config = req.app.get("config");
    // Absolute limit: a session never lives longer than 12 h, however active it is.
    if (Date.now() - s.createdAt > config.sessionAbsoluteMs) return s.destroy(() => next());
    // Re-read the account on every request so a deactivated user or a role change applies at once.
    const row = await db("staff_user as u").join("role as r", "r.role_id", "u.role_id")
      .where("u.user_id", s.userId).where("u.is_active", true)
      .first("u.user_id", "u.email", "u.first_name", "u.last_name", "r.role_name", "r.can_publish");
    if (!row) return s.destroy(() => next());
    req.user = row;
    res.locals.user = row;
    res.set("Cache-Control", "no-store"); // logged-in pages must not be kept by the browser or a proxy
    next();
  } catch (err) {
    next(err);
  }
}

function requireLogin(req, res, next) {
  if (req.user) return next();
  if (wantsJson(req)) return res.status(401).json({ error: "Sign in required" });
  res.redirect(303, `/login?next=${encodeURIComponent(safeNext(req.originalUrl, "/admin"))}`);
}

function requireRole(...roleNames) {
  return (req, res, next) => {
    if (!req.user) return requireLogin(req, res, next);
    if (roleNames.includes(req.user.role_name)) return next();
    if (wantsJson(req)) return res.status(403).json({ error: "Not allowed" });
    res.status(403).render("errors/403", { title: "Not allowed", pageClass: "page-error" });
  };
}

// Publishing to the public site. Reads role.can_publish (loaded fresh from the database by
// loadUser on every request) instead of a list of role names, so SRCA can change who may publish
// by editing the role table, with no code change. Today: admin and editor yes; viewer and field no.
function requirePublish(req, res, next) {
  if (!req.user) return requireLogin(req, res, next);
  if (req.user.can_publish === true) return next();
  if (wantsJson(req)) return res.status(403).json({ error: "Not allowed" });
  res.status(403).render("errors/403", { title: "Not allowed", pageClass: "page-error" });
}

// Per-response CSRF token for staff forms: <input type="hidden" name="_csrf" value="<%= csrfToken() %>">.
// Reuses the cookie's token while it is fresh, so two open tabs don't invalidate each other.
function staffCsrf({ csrf, now = () => Date.now() }) {
  return (req, res, next) => {
    let value;
    res.locals.csrfToken = () => {
      if (value) return value;
      const existing = csrf.verifyCookie(req);
      value = existing.ok && now() - existing.issuedAt < 60 * 60 * 1000 ? existing.value : csrf.issue(res);
      return value;
    };
    next();
  };
}

function requireCsrf(csrf) {
  return (req, res, next) => {
    if (csrf.verifySubmission(req).ok) return next();
    res.status(403).render("errors/csrf", { title: "Form could not be verified", pageClass: "page-error" });
  };
}

module.exports = { createSession, loadUser, requireLogin, requireRole, requirePublish, staffCsrf, requireCsrf, safeNext, SESSION_COOKIE };
