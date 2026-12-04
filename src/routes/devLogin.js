// LOCAL DEMO ONLY (npm run dev:local sets DEV_LOGIN_BYPASS=1): one-click sign in as a demo account,
// skipping password and two-step code, so the team can test quickly. app.js never mounts this when
// NODE_ENV=production, and it only answers requests to localhost for the @example.com demo accounts.
"use strict";

const express = require("express");

const DEV_ACCOUNTS = ["admin@example.com", "admin2@example.com", "editor@example.com", "viewer@example.com", "field@example.com"];

function createDevLoginRouter({ db }) {
  const router = express.Router();
  const local = (req) => ["localhost", "127.0.0.1", "::1"].includes(req.hostname);

  router.get("/sign-in", (req, res) => {
    if (!local(req)) return res.status(404).end();
    res.render("auth/dev-login", { title: "Test sign in (local only)", pageClass: "page-auth", accounts: DEV_ACCOUNTS });
  });

  router.get("/sign-in/:email", async (req, res, next) => {
    try {
      const email = String(req.params.email).toLowerCase();
      if (!local(req) || !DEV_ACCOUNTS.includes(email)) return res.status(404).end();
      const user = await db("staff_user as u").join("role as r", "r.role_id", "u.role_id")
        .whereRaw("lower(u.email) = ?", [email]).where("u.is_active", true).first("u.user_id", "r.role_name");
      if (!user) return res.status(404).send("That demo account is not set up. Restart npm run dev:local.");
      req.session.regenerate((err) => {
        if (err) return next(err);
        req.session.userId = user.user_id;
        req.session.mfaOk = true;
        req.session.createdAt = Date.now();
        req.session.save((e) => (e ? next(e) : res.redirect(303, user.role_name === "field" ? "/field" : "/admin")));
      });
    } catch (err) {
      next(err);
    }
  });
  return router;
}

module.exports = { createDevLoginRouter, DEV_ACCOUNTS };
