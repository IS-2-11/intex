// Site editor (admins only): edit text and photos ON the public page, then a second admin approves.
//   /about?edit=about       the real page with that area's editable spots outlined (admins only)
//   /about?preview=1        the real page showing waiting drafts, read only (admins only)
//   /admin/site-editor      list of editable areas, their status and the approval queue
//   /admin/site-editor/:g   one area: what changed (live vs draft), approve / send back / discard, history
// Storage and the two-person rule are in src/services/siteText.js.
"use strict";

const crypto = require("node:crypto");
const express = require("express");
const { requireRole, requirePublish, requireCsrf } = require("../middleware/auth");
const { createSiteText, renderMarkup, GROUPS, KEY_RE, groupOf, groupForPath } = require("../services/siteText");

const escapeAttr = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const isAdmin = (req) => req.user && req.user.role_name === "admin";
// Return to any public page path (never /admin, never another site).
const safeReturn = (p) => (typeof p === "string" && /^\/[a-z0-9/-]*$/.test(p) && !p.startsWith("//") && !p.startsWith("/admin") ? p : "/");

// Puts t(), siteImg(), siteImgCustom() and seImg() on res.locals for public pages.
function siteTextLocals({ db }) {
  const siteText = createSiteText({ db });
  return async (req, res, next) => {
    const mode = isAdmin(req) && req.method === "GET" ? (req.query.edit ? "edit" : req.query.preview === "1" ? "preview" : null) : null;
    // ?edit=<area> makes only that area's text editable (so ?edit=footer touches only the footer).
    const editGroup = mode === "edit" ? (Object.hasOwn(GROUPS, String(req.query.edit)) ? String(req.query.edit) : groupForPath(req.path)) : null;
    let map = {};
    try {
      map = mode ? await siteText.draftMap() : await siteText.liveMap();
    } catch {
      map = {}; // the page still works with its built-in text
    }
    const edit = mode === "edit" && Boolean(editGroup);
    const editable = (key) => edit && groupOf(key) === editGroup;
    res.locals.siteEditMode = mode;
    res.locals.siteEditMode = mode === "edit" && !edit ? null : mode; // a page with nothing editable just shows normally
    if (edit) {
      res.locals.siteEditGroup = editGroup;
      res.locals.siteEditGroupLabel = GROUPS[editGroup].label;
      res.locals.siteEditSaved = req.query.saved === "1";
      res.locals.siteEditError = req.session?.siteEditorError || null;
      if (req.session?.siteEditorError) delete req.session.siteEditorError;
      res.locals.siteEditReturn = safeReturn(req.path);
    }
    res.locals.t = (key, fallback) => {
      const value = Object.hasOwn(map, key) ? map[key] : fallback;
      const html = renderMarkup(value);
      if (!editable(key)) return html;
      return `<span class="se-block" data-se-key="${escapeAttr(key)}" data-se-original="${escapeAttr(value)}">${html}</span>`;
    };
    res.locals.siteImgCustom = (key) => Object.hasOwn(map, `img:${key}`);
    res.locals.siteImg = (key, fallback) => (Object.hasOwn(map, `img:${key}`) ? `/site-images/${map[`img:${key}`].slice(5)}` : fallback);
    res.locals.seImg = (key) => (editable(key) ? ` data-se-img="${escapeAttr(key)}"` : "");
    next();
  };
}

function createSiteEditorRouter({ db, csrf, storage }) {
  const router = express.Router();
  const siteText = createSiteText({ db });
  const admin = requireRole("admin");
  const checkCsrf = requireCsrf(csrf);
  const notFound = (res) => res.status(404).render("errors/404", { title: "Not found", pageClass: "page-error" });

  const takeError = (req) => {
    const e = req.session?.siteEditorError || null;
    if (e) delete req.session.siteEditorError;
    return e;
  };

  const NOTICES = {
    saved: "Draft saved. The public website has not changed.",
    submitted: "Submitted. Another admin now has to approve it before it goes live.",
    approved: "Approved and published. The change is live on the website now.",
    returned: "Sent back to the author with your note.",
    discarded: "Draft thrown away. The website still shows the live text.",
  };

  router.get("/site-editor", admin, async (req, res) => {
    res.render("admin/site-editor", {
      title: "Site editor", pageClass: "page-admin", areas: await siteText.overview(),
      notice: NOTICES[req.query.done] || null, me: req.user.user_id,
    });
  });

  router.get("/site-editor/:group", admin, async (req, res) => {
    const d = await siteText.detail(req.params.group);
    if (!d) return notFound(res);
    res.render("admin/site-editor-review", {
      title: `Site editor: ${d.label}`, pageClass: "page-admin", d, me: req.user.user_id,
      canPublish: req.user.can_publish === true, renderMarkup,
      notice: NOTICES[req.query.done] || null, error: takeError(req),
    });
  });

  // Save from the on-page editor. `changes` is JSON { key: text } of only the spots that changed.
  router.post("/site-editor/save", admin, checkCsrf, async (req, res) => {
    const back = safeReturn(req.body.return);
    const group = Object.hasOwn(GROUPS, String(req.body.group)) ? String(req.body.group) : "1";
    let changes;
    try {
      changes = JSON.parse(String(req.body.changes || "{}"));
    } catch {
      changes = null;
    }
    let originals = {};
    try {
      originals = JSON.parse(String(req.body.originals || "{}"));
    } catch {
      originals = {};
    }
    const result = await siteText.saveChanges(req.user.user_id, changes, originals);
    if (!result.ok) req.session.siteEditorError = result.error; // shown once; never free text in the URL
    res.redirect(303, `${back}?edit=${group}${result.ok ? "&saved=1" : ""}`);
  });

  const act = (fn, done) => async (req, res) => {
    const result = await fn(req);
    if (result.notFound) return notFound(res);
    const g = encodeURIComponent(req.params.group);
    if (!result.ok) {
      req.session.siteEditorError = result.error;
      return res.redirect(303, `/admin/site-editor/${g}`);
    }
    return res.redirect(303, done === "approved" || done === "discarded" ? `/admin/site-editor?done=${done}` : `/admin/site-editor/${g}?done=${done}`);
  };
  router.post("/site-editor/:group/submit", admin, checkCsrf, act((req) => siteText.submit(req.user.user_id, req.params.group), "submitted"));
  router.post("/site-editor/:group/approve", admin, requirePublish, checkCsrf, act((req) => siteText.approve(req.user.user_id, req.params.group), "approved"));
  router.post("/site-editor/:group/send-back", admin, checkCsrf, act((req) => siteText.sendBack(req.user.user_id, req.params.group, req.body.note), "returned"));
  router.post("/site-editor/:group/discard", admin, checkCsrf, act((req) => siteText.discard(req.user.user_id, req.params.group), "discarded"));

  // Photo upload from the on-page editor. The browser has already resized it and turned it into WebP.
  // The CSRF token comes in a header (the body is the image), so it is copied where requireCsrf looks.
  router.post(
    "/site-editor/image/:key",
    admin,
    (req, res, next) => {
      req.body = { _csrf: req.get("x-csrf-token") };
      next();
    },
    checkCsrf,
    express.raw({ type: "image/webp", limit: "4mb" }),
    async (req, res) => {
      const key = String(req.params.key);
      if (!KEY_RE.test(key) || !groupOf(key)) return res.status(400).json({ error: "Unknown image spot." });
      const body = req.body;
      // WebP files start with "RIFF....WEBP".
      if (!Buffer.isBuffer(body) || body.length < 12 || body.toString("ascii", 0, 4) !== "RIFF" || body.toString("ascii", 8, 12) !== "WEBP") {
        return res.status(400).json({ error: "That file could not be read as a photo. Try a JPG or PNG photo." });
      }
      const file = `site/${crypto.randomUUID()}.webp`;
      try {
        await storage.put({ key: file, body, contentType: "image/webp" });
      } catch {
        return res.status(503).json({ error: "Photo storage is not available right now. Try again later." });
      }
      const result = await siteText.saveChanges(req.user.user_id, { [`img:${key}`]: file });
      if (!result.ok) return res.status(400).json({ error: result.error });
      res.json({ ok: true, url: `/site-images/${file.slice(5)}` });
    }
  );

  return router;
}

// Public: serves uploaded site photos. Only files named like site/<uuid>.webp, never field photos.
function createSiteImageRouter({ storage }) {
  const router = express.Router();
  router.get("/:file", async (req, res, next) => {
    const m = /^([0-9a-f-]{36})\.webp$/.exec(req.params.file);
    if (!m) return next();
    try {
      const obj = await storage.get({ key: `site/${m[1]}.webp` });
      if (!obj) return next();
      res.set("Content-Type", "image/webp");
      res.set("Cache-Control", "public, max-age=2592000, immutable"); // each upload gets a new name
      res.send(obj.body);
    } catch (err) {
      next(err);
    }
  });
  return router;
}

module.exports = { siteTextLocals, createSiteEditorRouter, createSiteImageRouter };
