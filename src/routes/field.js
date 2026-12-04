// The field app (PWA) at /field and its JSON API at /field/api.
//
// Layout of this router, in order:
//   1. PUBLIC files the browser fetches WITHOUT a session: service worker, manifest, static assets.
//      They contain no data (the manifest and service worker are fetched by the browser itself,
//      sometimes without cookies, so they must not sit behind the login).
//   2. GET /field          the app shell (guardPage: redirects to the login when signed out)
//   3. /field/api/*        JSON API (guardApi: 401 JSON when signed out, plus the CSRF rule below)
//
// CSRF choice for the API: every state-changing request must carry the custom header
// "X-Requested-With: srca-field" (and a JSON or image body, which the parsers enforce). A web page on
// another site cannot add a custom header without a CORS preflight, and we send no CORS headers, so
// the browser blocks it. We also refuse requests the browser marks Sec-Fetch-Site: cross-site, and
// the login cookie is SameSite=Lax. We chose this over the form token used by /inquire because the
// phone keeps working offline: a one-time token issued by a page could be hours old by sync time.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const express = require("express");
const { validateEntry, validateResubmit, MAX_PHOTO_BYTES, UUID_RE } = require("../validation/fieldEntry");
const {
  ApiError, getFieldLookups, getValidationLookups, lookupsForPhone, saveFieldEntry, findOwnEntry, resubmitFieldEntry, findOwnPhoto, markPhotoUploaded, listMyEntries,
} = require("../services/fieldEntries");
const { StorageUnavailableError } = require("../services/photoStorage");

const STATIC_DIR = path.join(__dirname, "..", "field", "static");
const SW_FILE = path.join(__dirname, "..", "field", "sw.js");
const VIEW_FILE = path.join(__dirname, "..", "views", "field", "index.ejs");
const CSRF_HEADER = "srca-field";

// Files the service worker keeps for offline use (the page itself, "/field", is added by the worker).
function listShellAssets() {
  return fs.readdirSync(STATIC_DIR).sort().map((f) => `/field/static/${f}`).concat(["/field/manifest.webmanifest"]);
}

// A short fingerprint of everything the app consists of. The service worker's cache name contains it,
// so any change to the app makes the phone fetch a fresh copy (and drop the old one).
function appVersion() {
  const h = crypto.createHash("sha1");
  for (const f of fs.readdirSync(STATIC_DIR).sort()) h.update(f).update(fs.readFileSync(path.join(STATIC_DIR, f)));
  h.update(fs.readFileSync(VIEW_FILE)).update(fs.readFileSync(SW_FILE));
  return h.digest("hex").slice(0, 12);
}

function manifest() {
  return {
    id: "/field", name: "SR&C Field App", short_name: "SR&C Field",
    description: "Record visits, numbers and photos for Solomon Rise & Care, even without internet.",
    start_url: "/field", scope: "/field", display: "standalone", orientation: "portrait",
    background_color: "#edf5f8", theme_color: "#082e47", lang: "en",
    icons: [
      { src: "/field/static/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/field/static/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/field/static/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}

// Magic bytes: the first bytes of a file say what it really is, whatever the client claims.
function sniffImage(buf) {
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  return null;
}

function createFieldRouter({ db, config, storage, guardPage, guardApi, geocoder = null, now = () => Date.now() }) {
  const router = express.Router();
  const version = appVersion();
  const swSource = fs.readFileSync(SW_FILE, "utf8")
    .replace("__VERSION__", version)
    .replace("__ASSETS__", JSON.stringify(listShellAssets()));
  // The classic copy (no import, no Background Sync) for browsers without module service workers.
  const swClassic = swSource.replace(/\/\/ MODULE-ONLY-START[\s\S]*?\/\/ MODULE-ONLY-END\n?/g, "");

  // ---- 1. public files ----
  router.get("/sw.js", (req, res) => {
    // Never cached by the browser, so a new release is noticed within a day at most (usually at once).
    // Service-Worker-Allowed lets a script at /field/sw.js control the page "/field" itself
    // (its default scope would be "/field/", which does not include "/field").
    res.set({ "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache", "Service-Worker-Allowed": "/field" }).send(req.query.classic === "1" ? swClassic : swSource);
  });
  router.get("/manifest.webmanifest", (req, res) => {
    res.set({ "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "no-cache" }).send(JSON.stringify(manifest()));
  });
  router.use("/static", express.static(STATIC_DIR, {
    index: false, redirect: false, // no directory redirects: "/field/static" must not turn into "/field/static/"
    setHeaders(res) { res.setHeader("Cache-Control", "no-cache"); }, // always revalidate (cheap ETag check); the service worker is the offline copy
  }));

  // ---- 2. the app shell ----
  router.get("/", guardPage, (req, res) => {
    res.set("Cache-Control", "no-cache"); // the service worker stores a copy for offline use
    res.render("field/index", { layout: false, version });
  });

  // ---- 3. the API ----
  const api = express.Router();
  router.use("/api", guardApi, api);

  api.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (req.method === "GET" || req.method === "HEAD") return next();
    const site = req.get("sec-fetch-site");
    if (req.get("x-requested-with") !== CSRF_HEADER || (site && site !== "same-origin" && site !== "none")) {
      return res.status(403).json({ error: "forbidden", message: "This request did not come from the field app." });
    }
    next();
  });

  api.get("/lookups", async (req, res) => {
    const l = await getFieldLookups(db);
    const u = req.user;
    res.json({ user: { first_name: u.first_name, last_name: u.last_name }, server_time: new Date(now()).toISOString(), ...lookupsForPhone(l) });
  });

  api.get("/my-entries", async (req, res) => {
    res.json({ entries: await listMyEntries(db, req.user.user_id) });
  });

  // The entry (idempotent by client_uuid). 201 = created, 200 = we already had it.
  api.post("/entries", express.json({ limit: "64kb", type: "application/json" }), async (req, res) => {
    const checked = validateEntry(req.body, await getValidationLookups(db), now());
    if (!checked.valid) return res.status(422).json({ error: "validation_failed", errors: checked.errors });
    const result = await saveFieldEntry(db, req.user, checked.value, new Date(now()));
    let placeName = null;
    if (result.created && checked.value.location?.location_source === "gps" && geocoder) {
      try {
        placeName = await geocoder.reverseGeocode(checked.value.location.latitude, checked.value.location.longitude);
        if (placeName) await db("field_entry").where({ entry_id: result.entry_id }).update({ place_name: placeName });
      } catch { /* reverse geocoding is optional; never fail offline sync */ }
    }
    res.status(result.created ? 201 : 200).json({
      status: result.created ? "created" : result.conflict ? "conflict" : "existing", client_uuid: checked.value.client_uuid,
      entry_id: result.entry_id, review_status: result.review_status, version_no: result.version_no, photos: result.photos,
      ...(placeName ? { place_name: placeName } : {}),
    });
  });

  // The worker's change to their own entry: one the office marked "Needs update", or one still "Pending" (12-04). It goes back to
  // "Pending"; new photos are then sent with PUT /photos/:photo_uuid as usual. Repeats are safe.
  api.post("/entries/:client_uuid/resubmit", express.json({ limit: "64kb", type: "application/json" }), async (req, res) => {
    const uuid = req.params.client_uuid.toLowerCase();
    if (!UUID_RE.test(uuid)) throw new ApiError(400, "bad_entry_id", "Bad report id.");
    const entry = await findOwnEntry(db, uuid, req.user.user_id);
    if (!entry) throw new ApiError(404, "unknown_entry", "That report was not found.");
    const checked = validateResubmit(req.body, await getValidationLookups(db), entry, now());
    if (!checked.valid) return res.status(422).json({ error: "validation_failed", errors: checked.errors });
    const result = await resubmitFieldEntry(db, req.user, entry.entry_id, checked.value, new Date(now()));
    res.json({ ...result, client_uuid: uuid });
  });

  // One whole photo, idempotent by photo_uuid. The entry (and so the photo's record and consent)
  // must already be confirmed by the server, which is why the phone uploads photos after the entry.
  api.put("/photos/:photo_uuid", express.raw({ type: ["image/webp", "image/jpeg"], limit: MAX_PHOTO_BYTES }), async (req, res) => {
    const uuid = req.params.photo_uuid.toLowerCase();
    if (!UUID_RE.test(uuid)) throw new ApiError(400, "bad_photo_id", "Bad photo id.");
    const photo = await findOwnPhoto(db, uuid, req.user.user_id);
    if (!photo) throw new ApiError(404, "unknown_photo", "Send the entry first, then its photos.");
    if (photo.upload_status === "uploaded") return res.json({ status: "uploaded", photo_uuid: uuid, already: true });

    const body = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) throw new ApiError(415, "unsupported_type", "Send the photo as image/webp or image/jpeg.");
    const detected = sniffImage(body);
    const wantedExt = path.extname(photo.file_path) === ".webp" ? "image/webp" : "image/jpeg";
    // The file must really be an image, of the type the entry promised (the stored key's extension).
    if (!detected || detected !== wantedExt || !req.is(detected)) {
      throw new ApiError(415, "bad_image", "That file is not the image it said it was.");
    }
    try {
      await storage.put({ key: photo.file_path, body, contentType: detected });
    } catch (err) {
      if (err instanceof StorageUnavailableError) throw new ApiError(503, "photo_storage_unavailable", "Photo storage is not set up yet. Try again later.");
      console.error(`Photo store failed: ${err?.name}`);
      throw new ApiError(502, "photo_store_failed", "The photo could not be saved. Try again.");
    }
    await markPhotoUploaded(db, photo.photo_id, body.length);
    res.json({ status: "uploaded", photo_uuid: uuid, bytes: body.length });
  });

  // JSON errors for the API (the site-wide handler would answer with an HTML page).
  // eslint-disable-next-line no-unused-vars
  api.use((err, req, res, next) => {
    if (err instanceof ApiError) return res.status(err.status).json({ error: err.code, message: err.message });
    if (err?.type === "entity.too.large") return res.status(413).json({ error: "too_large", message: "That is too big to send." });
    if (err?.type === "entity.parse.failed" || err?.type === "encoding.unsupported") return res.status(400).json({ error: "bad_request", message: "Could not read that request." });
    console.error(`Field API error on ${req.method} ${req.path}: ${err?.name}: ${err?.message}`);
    res.status(500).json({ error: "server_error", message: "Something went wrong on our side. Try again soon." });
  });
  api.use((req, res) => res.status(404).json({ error: "not_found" }));

  return router;
}

module.exports = { createFieldRouter, sniffImage, listShellAssets, CSRF_HEADER };
