// TEMPORARY, FAIL-CLOSED guards for /field until the real login (requireRole in
// src/middleware/auth.js) is merged. Until something sets req.user, nobody gets in.
// At merge time app.js should pass requireRole("field", "admin", "editor") instead.
"use strict";

const ALLOWED_ROLES = ["field", "admin", "editor"];

const allowed = (req) => Boolean(req.user && ALLOWED_ROLES.includes(req.user.role_name));

function placeholderGuardPage(req, res, next) {
  if (allowed(req)) return next();
  res.redirect(302, `/login?next=${encodeURIComponent(req.originalUrl)}`);
}

function placeholderGuardApi(req, res, next) {
  if (allowed(req)) return next();
  res.status(401).json({ error: "unauthenticated", message: "Please sign in again." });
}

module.exports = { placeholderGuardPage, placeholderGuardApi, ALLOWED_ROLES };
