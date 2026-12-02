// CSRF protection without server-side sessions: a SIGNED DOUBLE-SUBMIT COOKIE.
//
// How it works: when the form is shown we make a token "<issuedAtMs>.<random>" and sign it with a
// server secret (HMAC-SHA256). The signed token goes into a cookie AND into a hidden form field.
// On POST both must be present, the signature must be valid, and the two copies must match. A
// different website can make a visitor's browser send the cookie, but it can't read it, so it can't
// put the matching value in the form.
//
// The issued-at time is inside the signed token, so we also get a tamper-proof "how long did the
// visitor take to fill the form" number for the anti-bot minimum-time check, without a database.
"use strict";

const crypto = require("node:crypto");

const COOKIE = "srca_form";
const MAX_AGE_MS = 2 * 60 * 60 * 1000; // a form left open for over 2 hours must be reloaded

function sign(secret, token) {
  return crypto.createHmac("sha256", secret).update(token).digest("base64url");
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  // timingSafeEqual throws on different lengths, and compares in constant time otherwise so an
  // attacker can't guess a signature one character at a time from response timing.
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

// cookieName/cookiePath default to the inquiry form's; the staff pages use a second instance
// (path "/") so the two never overwrite each other.
function createCsrf({ secret, secure, now = () => Date.now(), cookieName = COOKIE, cookiePath = "/inquire" }) {
  function issue(res) {
    const token = `${now()}.${crypto.randomBytes(18).toString("base64url")}`;
    const value = `${token}.${sign(secret, token)}`;
    res.cookie(cookieName, value, {
      httpOnly: true, // page scripts can't read it
      sameSite: "lax",
      secure, // HTTPS only in production
      path: cookiePath,
      maxAge: MAX_AGE_MS,
    });
    return value;
  }

  // Returns { ok, expired, value, issuedAt }. "value" is the verified token to put in the form.
  function verifyCookie(req) {
    const raw = req.cookies?.[cookieName];
    if (typeof raw !== "string") return { ok: false };
    const parts = raw.split(".");
    if (parts.length !== 3) return { ok: false };
    const token = `${parts[0]}.${parts[1]}`;
    if (!safeEqual(sign(secret, token), parts[2])) return { ok: false };
    const issuedAt = Number(parts[0]);
    if (!Number.isFinite(issuedAt)) return { ok: false };
    return { ok: true, value: raw, issuedAt, expired: now() - issuedAt > MAX_AGE_MS };
  }

  // Checks the cookie AND the hidden field belong together.
  function verifySubmission(req) {
    const fromCookie = verifyCookie(req);
    if (!fromCookie.ok) return { ok: false };
    const fromField = req.body?._csrf;
    if (typeof fromField !== "string" || !safeEqual(fromField, fromCookie.value)) return { ok: false };
    return fromCookie;
  }

  return { issue, verifyCookie, verifySubmission };
}

module.exports = { createCsrf };
