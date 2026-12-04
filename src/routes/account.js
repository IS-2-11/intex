// Account page for every signed-in staff member (the name box at the top of the staff menu links here).
//   GET  /account                         the page: profile, sign-in & security, display, notifications, help
//   POST /account/profile                 first / last name (staff_user) and phone (staff_preference)
//   POST /account/display                 text size, light / dark / match device, language
//   POST /account/notifications           email me when an inquiry is assigned to me
//   POST /account/sessions/sign-out-others  ends every other session of this user
//   POST /account/mfa/reset               current password required; clears two-step and signs out, so the
//                                         next sign-in sets it up again on a new phone (same as an admin reset)
//   POST /account/photo                   body = a WebP the browser already resized (public/js/account-photo.js)
//   POST /account/photo/remove
//   GET  /account/photo/:userId.webp      profile photos are shown to signed-in staff only, never the public
// Change password stays at /account/password (src/routes/auth.js).
"use strict";

const crypto = require("node:crypto");
const express = require("express");
const { requireLogin, requireCsrf } = require("../middleware/auth");
const { createAccountSettings, MissingTableError, TEXT_SIZES, THEMES, LANGUAGES, PHOTO_RE } = require("../services/accountSettings");
const { webpSize } = require("../services/recordPhotos");
const { audit } = require("../services/audit");

const MAX_PHOTO_BYTES = 2 * 1024 * 1024; // the browser sends at most 512 px, so this is generous
const NOTICES = {
  profile: "Your profile was saved.",
  display: "Your display settings were saved.",
  notifications: "Your notification settings were saved.",
  sessions: "You were signed out on every other device.",
};

function createAccountRouter({ db, csrf, users, passwords, storage }) {
  const router = express.Router();
  const checkCsrf = requireCsrf(csrf);
  const settings = createAccountSettings({ db });

  // Every signed-in page gets the user's display settings (text size, theme, language, photo).
  router.use(async (req, res, next) => {
    if (!req.user) return next();
    try {
      res.locals.userPrefs = await settings.get(req.user.user_id);
    } catch {
      res.locals.userPrefs = null; // a settings problem must never stop a page loading
    }
    next();
  });

  async function render(req, res, { status = 200, error = null, notice = null, values = null } = {}) {
    const [prefs, sessions, row] = await Promise.all([
      settings.get(req.user.user_id),
      db("session").whereRaw(`sess->>'userId' = ?`, [String(req.user.user_id)]).count({ n: "*" }).first().catch(() => ({ n: 1 })),
      db("staff_user").where({ user_id: req.user.user_id }).first("mfa_enabled", "last_login_at"),
    ]);
    res.status(status).render("account/index", {
      title: "Your account",
      pageClass: "page-admin",
      prefs,
      values: values || { first_name: req.user.first_name, last_name: req.user.last_name, phone: prefs.phone || "" },
      otherSessions: Math.max(0, Number(sessions?.n || 1) - 1),
      mfaEnabled: Boolean(row?.mfa_enabled),
      lastLoginAt: row?.last_login_at || null,
      TEXT_SIZES, THEMES, LANGUAGES,
      error,
      notice: notice || NOTICES[req.query.saved] || null,
    });
  }

  const saved = (res, which) => res.redirect(303, `/account?saved=${which}#${which}`);
  const saveOr = async (req, res, fields, event, which) => {
    try {
      await settings.save(req.user.user_id, fields, event);
      saved(res, which);
    } catch (err) {
      if (err instanceof MissingTableError) return render(req, res, { status: 503, error: err.message });
      throw err;
    }
  };

  router.get("/account", requireLogin, (req, res) => render(req, res));

  router.post("/account/profile", requireLogin, checkCsrf, async (req, res) => {
    const first = String(req.body.first_name ?? "").trim();
    const last = String(req.body.last_name ?? "").trim();
    const phone = String(req.body.phone ?? "").trim();
    const values = { first_name: first, last_name: last, phone };
    if (!first || !last || first.length > 80 || last.length > 80) {
      return render(req, res, { status: 422, error: "Enter a first and last name (up to 80 characters each).", values });
    }
    if (phone && !/^[0-9+()\-.\s]{5,40}$/.test(phone)) {
      return render(req, res, { status: 422, error: "Enter the phone number with digits, spaces and + ( ) - only, or leave it empty.", values });
    }
    if (first !== req.user.first_name || last !== req.user.last_name) {
      await db.transaction(async (trx) => {
        await trx("staff_user").where({ user_id: req.user.user_id }).update({ first_name: first, last_name: last });
        await audit(trx, { userId: req.user.user_id, action: "update", recordId: req.user.user_id, details: { event: "profile_name_changed" } });
      });
    }
    return saveOr(req, res, { phone: phone || null }, "profile_changed", "profile");
  });

  router.post("/account/display", requireLogin, checkCsrf, async (req, res) => {
    const pick = (value, allowed) => (allowed.includes(value) ? value : null);
    const fields = {
      text_size: pick(req.body.text_size, TEXT_SIZES),
      theme: pick(req.body.theme, THEMES),
      language: pick(req.body.language, LANGUAGES.map(([code]) => code)),
    };
    return saveOr(req, res, fields, "display_settings_changed", "display");
  });

  router.post("/account/notifications", requireLogin, checkCsrf, async (req, res) => {
    return saveOr(req, res, { notify_assigned: req.body.notify_assigned === "1" }, "notification_settings_changed", "notifications");
  });

  router.post("/account/sessions/sign-out-others", requireLogin, checkCsrf, async (req, res) => {
    await users.revokeSessions(req.user.user_id, req.sessionID);
    await audit(db, { userId: req.user.user_id, action: "login", recordId: req.user.user_id, details: { event: "signed_out_other_sessions" } });
    saved(res, "sessions");
  });

  router.post("/account/mfa/reset", requireLogin, checkCsrf, async (req, res) => {
    const row = await users.findById(req.user.user_id);
    if (typeof req.body.current_password !== "string" || !(await passwords.verify(req.body.current_password, row.password_hash))) {
      return render(req, res, { status: 401, error: "Your password is not correct, so two-step sign-in was not reset." });
    }
    await users.resetMfa(req.user.user_id, req.user.user_id);
    await users.revokeSessions(req.user.user_id);
    req.session.destroy(() => {
      res.clearCookie("srca_sid", { path: "/" });
      res.redirect(303, "/login?mfa_reset=1");
    });
  });

  // ---------- profile photo ----------
  const csrfFromHeader = (req, res, next) => {
    req.body = { _csrf: req.get("x-csrf-token") };
    next();
  };

  router.post(
    "/account/photo",
    requireLogin, csrfFromHeader, checkCsrf,
    express.raw({ type: "image/webp", limit: MAX_PHOTO_BYTES }),
    async (req, res, next) => {
      const size = webpSize(req.body);
      if (!size || !size.width || !size.height) return res.status(400).json({ error: "That file could not be read as a photo. Try a JPG or PNG photo." });
      const key = `staff/${crypto.randomUUID()}.webp`;
      try {
        await storage.put({ key, body: req.body, contentType: "image/webp" });
      } catch {
        return res.status(503).json({ error: "Photo storage is not available right now. Try again later." });
      }
      try {
        await settings.save(req.user.user_id, { photo_path: key }, "profile_photo_changed");
        res.json({ ok: true, url: `/account/photo/${req.user.user_id}.webp?v=${key.slice(6, 14)}` });
      } catch (err) {
        if (err instanceof MissingTableError) return res.status(503).json({ error: err.message });
        next(err);
      }
    }
  );

  router.post("/account/photo/remove", requireLogin, checkCsrf, async (req, res) => {
    return saveOr(req, res, { photo_path: null }, "profile_photo_removed", "profile");
  });

  router.use("/account/photo", (err, req, res, next) => {
    if (err?.type === "entity.too.large") return res.status(413).json({ error: "The photo is too big. The limit is 2 MB." });
    next(err);
  });

  router.get("/account/photo/:file", requireLogin, async (req, res, next) => {
    const m = /^(\d{1,9})\.webp$/.exec(req.params.file);
    if (!m) return next();
    try {
      const { photo_path: key } = await settings.get(Number(m[1]));
      if (!key || !PHOTO_RE.test(key)) return next();
      const obj = await storage.get({ key });
      if (!obj) return next();
      res.set("Content-Type", "image/webp");
      res.set("Cache-Control", "private, max-age=86400");
      res.send(obj.body);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { createAccountRouter };
