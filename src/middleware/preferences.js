// Visitor cookie preferences (P-02 / W-08):
//   - srca_cookie_ack=1   hides the essential-cookies notice banner once dismissed
"use strict";

const express = require("express");
const { safeNext } = require("./auth");

const COOKIE_ACK_COOKIE = "srca_cookie_ack";

// Runs on every request so templates know whether to show the cookie notice (res.locals.cookieAck).
function readPreferences(req, res, next) {
  const cookies = req.cookies || {};
  res.locals.cookieAck = cookies[COOKIE_ACK_COOKIE] === "1";
  next();
}

function createPreferencesRouter({ isProduction }) {
  const router = express.Router();
  const baseCookie = { httpOnly: false, sameSite: "lax", secure: isProduction, path: "/" };

  // "Got it" on the cookie notice: remember it for a year, then go back to the page the visitor was on.
  // safeNext() only allows paths on our own site (prevents open redirects). 303 turns the POST into a GET.
  router.post("/cookie-notice", (req, res) => {
    res.cookie(COOKIE_ACK_COOKIE, "1", { ...baseCookie, maxAge: 365 * 86400 * 1000 });
    res.redirect(303, safeNext(req.body?.next, "/"));
  });

  return router;
}

module.exports = { readPreferences, createPreferencesRouter, COOKIE_ACK_COOKIE };
