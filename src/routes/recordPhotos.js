// Story and business photos, uploaded from the Records & lists edit form (public/js/record-photo.js).
//   POST /admin/record-photos/:kind/:id          kind = story | business. Body = the WebP the browser
//                                                already resized; alt text in the X-Photo-Alt header
//                                                (URL-encoded, because headers must be plain ASCII);
//                                                CSRF token in X-CSRF-Token. Answers { url, alt, width, height }.
//   POST /admin/record-photos/:kind/:id/remove   takes the photo off (JSON body not needed; token in header).
// Storage and the "why" are in src/services/recordPhotos.js.
//
// WHO: admin or editor (the roles that can edit stories and business records) AND publish permission,
// because the photo shows on the public page straight away. Viewers and field staff get 403.
"use strict";

const crypto = require("node:crypto");
const express = require("express");
const { requireRole, requirePublish, requireCsrf } = require("../middleware/auth");
const { createRecordPhotos, webpSize, cleanAlt, KINDS } = require("../services/recordPhotos");

// The browser sends at most 2560 px WebP at quality 0.78 (about 300-900 KB), so 4 MB is generous
// and matches the Site editor's limit. nginx already allows bigger bodies for PDF uploads.
const MAX_PHOTO_BYTES = 4 * 1024 * 1024;

function createRecordPhotosRouter({ db, csrf, storage }) {
  const router = express.Router();
  const write = requireRole("admin", "editor");
  const checkCsrf = requireCsrf(csrf);
  const photos = createRecordPhotos({ db });
  // The body is the image (or empty), so the token comes in a header; copy it where requireCsrf looks.
  const csrfFromHeader = (req, res, next) => {
    req.body = { _csrf: req.get("x-csrf-token") };
    next();
  };

  // The record must exist: a story by id, or a program that really is a business.
  async function recordExists(kind, id) {
    if (kind === "story") return Boolean(await db("story").where({ story_id: id }).first("story_id"));
    return Boolean(await db("program").where({ program_id: id, program_type: "business" }).first("program_id"));
  }

  // Shared checks for both routes: known kind, numeric id, existing record.
  const target = async (req, res, next) => {
    const kind = String(req.params.kind);
    const id = /^\d{1,9}$/.test(String(req.params.id)) ? Number(req.params.id) : null;
    if (!KINDS.includes(kind) || !id) return res.status(404).json({ error: "Unknown record." });
    try {
      if (!(await recordExists(kind, id))) return res.status(404).json({ error: "That record no longer exists." });
    } catch (err) {
      return next(err);
    }
    req.photoTarget = { kind, id };
    next();
  };

  router.post(
    "/record-photos/:kind/:id",
    write, requirePublish, csrfFromHeader, checkCsrf,
    express.raw({ type: "image/webp", limit: MAX_PHOTO_BYTES }),
    target,
    async (req, res, next) => {
      let alt = null;
      try {
        alt = cleanAlt(decodeURIComponent(req.get("x-photo-alt") || ""));
      } catch {
        alt = null; // a broken %-sequence counts as missing
      }
      if (!alt) return res.status(400).json({ error: "Add a short description of the photo (alt text) first." });
      // Must really be WebP ("RIFF....WEBP" plus a readable size), whatever Content-Type claimed.
      const size = webpSize(req.body);
      if (!size || !size.width || !size.height) {
        return res.status(400).json({ error: "That file could not be read as a photo. Try a JPG or PNG photo." });
      }
      const file = `site/${crypto.randomUUID()}.webp`; // a new name every time, so caches never show an old photo
      try {
        await storage.put({ key: file, body: req.body, contentType: "image/webp" });
      } catch {
        return res.status(503).json({ error: "Photo storage is not available right now. Try again later." });
      }
      try {
        const { kind, id } = req.photoTarget;
        await photos.save(req.user.user_id, kind, id, { file, alt, ...size });
        res.json({ ok: true, ...(await photos.get(kind, id)) });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post("/record-photos/:kind/:id/remove", write, requirePublish, csrfFromHeader, checkCsrf, target, async (req, res, next) => {
    try {
      const { kind, id } = req.photoTarget;
      await photos.remove(req.user.user_id, kind, id);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Too big (express.raw) or a wrong Content-Type: answer in JSON so the form can show it.
  router.use("/record-photos", (err, req, res, next) => {
    if (err?.type === "entity.too.large") return res.status(413).json({ error: "The photo is too big. The limit is 4 MB." });
    next(err);
  });

  return router;
}

module.exports = { createRecordPhotosRouter, MAX_PHOTO_BYTES };
