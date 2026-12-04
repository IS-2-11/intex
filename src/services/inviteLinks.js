// One-time "set your password" links for new staff (and "Resend invite" from the Staff users page).
//
// WHY a stateless signed token instead of a table of tokens: we could not run a database migration
// on the live site for this feature, so nothing new is stored. The link carries
//   base64url("<userId>.<expiresAtMs>") + "." + base64url(HMAC-SHA256(key, "userId|expiresAt|password_hash"))
// and the server re-computes the HMAC from the CURRENT row. Consequences we rely on:
//  * Single use: choosing a password changes password_hash, so the old signature no longer matches.
//    "Resend invite" does not change the hash, so an older unused link keeps working until it
//    expires or one of them is used (acceptable: each link still goes only to the user's own inbox).
//  * Expiry: 72 hours, checked against the signed expiresAt (it can't be edited without breaking the HMAC).
//  * Key: derived from SESSION_SECRET with HKDF (info "srca-invite-v1"), like the MFA key in
//    src/config/index.js, so no new setting is needed. Rotating SESSION_SECRET voids all open links.
// The token is a secret: it is put in the email and (only as a fallback) shown once to the admin.
// It is never written to the audit log or app logs. It travels in the query string because the
// request logger records req.path only (no query), and helmet's Referrer-Policy is no-referrer.
"use strict";

const crypto = require("node:crypto");

const INVITE_TTL_MS = 72 * 60 * 60 * 1000;

function createInviteLinks({ secret, baseUrl = "", now = () => Date.now() }) {
  if (!secret) throw new Error("invite links need SESSION_SECRET");
  const key = Buffer.from(crypto.hkdfSync("sha256", secret, Buffer.alloc(0), "srca-invite-v1", 32));
  const sign = (userId, expiresAt, passwordHash) =>
    crypto.createHmac("sha256", key).update(`${userId}|${expiresAt}|${passwordHash}`).digest();

  // Builds a fresh token for a staff_user row (needs user_id and password_hash).
  function makeToken(user) {
    const expiresAt = now() + INVITE_TTL_MS;
    const payload = Buffer.from(`${user.user_id}.${expiresAt}`).toString("base64url");
    return `${payload}.${sign(user.user_id, expiresAt, user.password_hash).toString("base64url")}`;
  }

  // The full link that goes in the email. baseUrl is PUBLIC_BASE_URL (config.email.baseUrl).
  const linkFor = (user) => `${baseUrl}/set-password?token=${makeToken(user)}`;

  // Reads the user id out of a token WITHOUT trusting it yet (the caller loads that row and then
  // calls verify). Returns null for anything malformed.
  function parse(token) {
    if (typeof token !== "string" || token.length > 300) return null;
    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const m = Buffer.from(parts[0], "base64url").toString("utf8").match(/^(\d{1,12})\.(\d{1,15})$/);
    if (!m) return null;
    return { userId: Number(m[1]), expiresAt: Number(m[2]), sig: Buffer.from(parts[1], "base64url") };
  }

  // "ok", "expired" or "invalid" for a parsed token against the user's current row.
  // timingSafeEqual so the comparison time doesn't leak how many signature bytes were right.
  function verify(parsed, user) {
    if (!parsed || !user || user.user_id !== parsed.userId) return "invalid";
    const expected = sign(user.user_id, parsed.expiresAt, user.password_hash);
    if (parsed.sig.length !== expected.length || !crypto.timingSafeEqual(parsed.sig, expected)) return "invalid";
    if (now() > parsed.expiresAt) return "expired";
    return "ok";
  }

  return { makeToken, linkFor, parse, verify };
}

module.exports = { createInviteLinks, INVITE_TTL_MS };
