// Visitor cookie preferences (P-02 / W-08):
//   - srca_data_saver=1   skips large decorative photos on public pages
//   - srca_cookie_ack=1   hides the essential-cookies notice banner once dismissed
"use strict";

const express = require("express");
const { safeNext } = require("./auth");

const DATA_SAVER_COOKIE = "srca_data_saver";
const COOKIE_ACK_COOKIE = "srca_cookie_ack";

function readPreferences(req, res, next) {
  const cookies = req.cookies || {};
  res.locals.dataSaver = cookies[DATA_SAVER_COOKIE] === "1";
  res.locals.cookieAck = cookies[COOKIE_ACK_COOKIE] === "1";
  next();
}

function createPreferencesRouter({ isProduction }) {
  const router = express.Router();
  const baseCookie = { httpOnly: false, sameSite: "lax", secure: isProduction, path: "/" };

  router.post("/data-saver", (req, res) => {
    const mode = req.body?.mode;
    const enable = mode === "on" ? true : mode === "off" ? false : !res.locals.dataSaver;
    if (enable) res.cookie(DATA_SAVER_COOKIE, "1", { ...baseCookie, maxAge: 180 * 86400 * 1000 });
    else res.clearCookie(DATA_SAVER_COOKIE, baseCookie);
    res.redirect(303, safeNext(req.body?.next, "/"));
  });

  router.post("/cookie-notice", (req, res) => {
    res.cookie(COOKIE_ACK_COOKIE, "1", { ...baseCookie, maxAge: 365 * 86400 * 1000 });
    res.redirect(303, safeNext(req.body?.next, "/"));
  });

  return router;
}

module.exports = { readPreferences, createPreferencesRouter, DATA_SAVER_COOKIE, COOKIE_ACK_COOKIE };
