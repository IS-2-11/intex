// Staff pages for field entries (A-01):
//   GET  /admin/review                          queue tabs: pending, approved, needs-update
//   GET  /admin/entries                         all entries, with filters
//   GET  /admin/entries/:id                     one entry: numbers, place, photos and consent
//   GET  /admin/entries/:id/photos/:photoId     a photo, streamed from private storage
//   POST /admin/review/:id/approve              (admin, editor)
//   POST /admin/review/:id/request-changes      (admin, editor) needs a note for the field worker
//   GET/POST /admin/entries/:id/edit            (admin) correct an entry; it goes back to Pending
//   GET  /admin/conflicts                       entries whose phone sent a copy based on an old version
//   GET  /admin/entries/:id/conflicts           office version and phone copies side by side
//   POST /admin/entries/:id/conflicts/:versionId/resolve  (admin) keep the office's or use the phone's
// Viewers only read. The field role gets 403 on all of them.
"use strict";

const express = require("express");
const { requireRole, requireCsrf } = require("../middleware/auth");
const { createReviews, TABS, NOTE_MAX } = require("../services/reviews");
const { createConflicts } = require("../services/conflicts");
const { validDate } = require("../validation/fieldEntry");

const CONFLICTS = {
  reviewed: "Someone has already reviewed this entry. Its current status is shown below.",
  changed: "This entry changed after you opened it. Check it again before you decide.",
  uploading: "Some photos are still on the phone. Approve this entry after they arrive, so every photo gets reviewed.",
};

function createReviewRouter({ db, csrf, storage, now = () => Date.now() }) {
  const router = express.Router();
  const reviews = createReviews({ db });
  const conflicts = createConflicts({ db });
  const read = requireRole("admin", "editor", "viewer");
  const write = requireRole("admin", "editor");
  const adminOnly = requireRole("admin");
  const checkCsrf = requireCsrf(csrf);
  const parseId = (v) => (typeof v === "string" && /^[1-9]\d{0,8}$/.test(v) ? Number(v) : null);
  const str = (v) => (typeof v === "string" ? v : "");
  const pageOf = (req) => parseId(req.query.page) || 1;
  const notFound = (res) => res.status(404).render("errors/404", { title: "Not found", pageClass: "page-error" });

  async function renderEntry(req, res, id, { status = 200, notice = null, error = null, note = "" } = {}) {
    const entry = await reviews.getEntry(id);
    if (!entry) return notFound(res);
    res.status(status).render("admin/entry", {
      title: `Entry #${id}`, entry, notice, error, note, NOTE_MAX, openConflicts: await conflicts.openCountFor(id),
      canReview: ["admin", "editor"].includes(req.user.role_name) && entry.status_name === "Pending",
      canEdit: req.user.role_name === "admin",
    });
  }

  router.get("/review", read, async (req, res) => {
    const tab = Object.hasOwn(TABS, str(req.query.tab)) ? req.query.tab : "pending";
    const [list, counts, conflictCount] = await Promise.all([reviews.listQueue(tab, pageOf(req)), reviews.tabCounts(), conflicts.countOpen()]);
    res.render("admin/review", { title: "Field reports", ...list, counts, conflictCount, tab, deleted: parseId(req.query.deleted), tabs: TABS, saved: Object.hasOwn(TABS, str(req.query.saved)) ? TABS[req.query.saved] : null });
  });

  for (const decision of ["approve", "request-changes"]) {
    router.post(`/review/:id/${decision}`, write, checkCsrf, async (req, res) => {
      const id = parseId(req.params.id);
      if (!id) return notFound(res);
      const note = str(req.body.note).replace(/\r\n?/g, "\n").trim();
      if (note.length > NOTE_MAX) return renderEntry(req, res, id, { status: 422, error: `Keep the note under ${NOTE_MAX} letters.`, note });
      if (decision === "request-changes" && !note) return renderEntry(req, res, id, { status: 422, error: "Write a note so the field worker knows what to change." });
      const outcome = await reviews.decide(req.user.user_id, id, decision, { version: parseId(req.body.version), note });
      if (outcome === "missing") return notFound(res);
      if (outcome !== "saved") return renderEntry(req, res, id, { status: 409, error: CONFLICTS[outcome], note });
      res.redirect(303, `/admin/review?saved=${decision === "approve" ? "approved" : "needs-update"}`);
    });
  }

  router.get("/entries", read, async (req, res) => {
    const date = (v) => (validDate(str(v)) ? v : "");
    const filter = {
      status: Object.hasOwn(TABS, str(req.query.status)) ? req.query.status : "",
      pillar: parseId(req.query.pillar), program: parseId(req.query.program), from: date(req.query.from), to: date(req.query.to),
    };
    const [list, programs, pillars, counts] = await Promise.all([reviews.listEntries({ ...filter, page: pageOf(req) }), reviews.listPrograms(), reviews.listPillars(), reviews.tabCounts()]);
    const query = new URLSearchParams(Object.entries(filter).filter(([, v]) => v).map(([k, v]) => [k, String(v)])).toString();
    res.render("admin/entries", { title: "Field reports", ...list, filter, query, programs, pillars, tabs: TABS, counts });
  });

  router.get("/entries/:id", read, async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return notFound(res);
    await renderEntry(req, res, id, { notice: req.query.saved === "1" ? "Entry saved. It is back in the review queue." : null });
  });

  router.post("/entries/:id/delete", adminOnly, checkCsrf, async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return notFound(res);
    const status = str(req.body.status);
    const outcome = await reviews.deleteEntry(req.user.user_id, id, parseId(req.body.version), status);
    if (outcome === "missing") return notFound(res);
    if (outcome === "changed") return renderEntry(req, res, id, { status: 409, error: CONFLICTS.changed });
    const tab = Object.keys(TABS).find((key) => TABS[key] === status) || "pending";
    res.redirect(303, `/admin/review?tab=${tab}&deleted=${id}`);
  });

  router.get("/entries/:id/photos/:photoId", read, async (req, res) => {
    const id = parseId(req.params.id);
    const photoId = parseId(req.params.photoId);
    const photo = id && photoId ? await reviews.getPhoto(id, photoId) : null;
    if (!photo) return notFound(res);
    const stored = await storage.get({ key: photo.file_path });
    if (!stored) return notFound(res);
    // Private: these may show people whose photo is not approved for the public.
    res.set("Cache-Control", "private, no-store").type(stored.contentType).send(stored.body);
  });

  async function renderEdit(res, entry, { status = 200, errors = [], form } = {}) {
    const [programs, metricTypes] = await Promise.all([reviews.listPrograms(), reviews.editableMetrics(entry)]);
    res.status(status).render("admin/entry-edit", { title: `Edit entry #${entry.entry_id}`, entry, programs, metricTypes, errors, form, NOTE_MAX });
  }

  router.get("/entries/:id/edit", adminOnly, async (req, res) => {
    const id = parseId(req.params.id);
    const entry = id ? await reviews.getEntry(id) : null;
    if (!entry) return notFound(res);
    const form = { version: entry.version_no, program_id: entry.program_id, entry_date: entry.entry_date, note: entry.note || "" };
    for (const m of entry.metrics) form[`metric_${m.metric_type_id}`] = String(Number(m.metric_value));
    await renderEdit(res, entry, { form });
  });

  router.post("/entries/:id/edit", adminOnly, checkCsrf, async (req, res) => {
    const id = parseId(req.params.id);
    const entry = id ? await reviews.getEntry(id) : null;
    if (!entry) return notFound(res);
    const { errors, values } = await reviews.validateEdit(entry, req.body, now());
    if (errors.length) return renderEdit(res, entry, { status: 422, errors, form: req.body });
    const outcome = await reviews.saveEdit(req.user.user_id, id, parseId(req.body.version), values);
    if (outcome === "missing") return notFound(res);
    if (outcome === "changed") return renderEntry(req, res, id, { status: 409, error: "This entry changed after you opened it, so your edit was not saved. Check it and edit again." });
    res.redirect(303, `/admin/entries/${id}?saved=1`);
  });

  // ---- Sync conflicts (F-06): staff see both versions and choose ----
  const RESOLVED = {
    kept_office: "Kept the office's version. The phone's copy is saved in the entry's history.",
    used_phone: "Used the phone's version. The entry is back in the review queue.",
  };
  const NOT_RESOLVED = {
    resolved: "Someone has already decided on that copy.",
    changed: "This entry changed after you opened the comparison. Check both versions again before you choose.",
    invalid: "That copy can no longer be used (its project or kind of entry was removed). Keep the office's version instead.",
  };

  async function renderCompare(req, res, id, { status = 200, notice = null, error = null } = {}) {
    const data = await conflicts.compare(id);
    if (!data) return notFound(res);
    res.status(status).render("admin/entry-conflicts", { title: `Compare versions of entry #${id}`, ...data, notice, error, canResolve: req.user.role_name === "admin" });
  }

  router.get("/conflicts", read, async (req, res) => {
    res.render("admin/conflicts", { title: "Sync conflicts", rows: await conflicts.listOpen(), saved: req.query.saved === "1" });
  });

  router.get("/entries/:id/conflicts", read, async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return notFound(res);
    await renderCompare(req, res, id, { notice: RESOLVED[str(req.query.saved)] || null });
  });

  router.post("/entries/:id/conflicts/:versionId/resolve", adminOnly, checkCsrf, async (req, res) => {
    const id = parseId(req.params.id);
    const versionId = parseId(req.params.versionId);
    if (!id || !versionId) return notFound(res);
    const outcome = await conflicts.resolve(req.user.user_id, id, versionId, str(req.body.choice), parseId(req.body.version));
    if (outcome === "missing") return notFound(res);
    if (NOT_RESOLVED[outcome]) return renderCompare(req, res, id, { status: 409, error: NOT_RESOLVED[outcome] });
    if (!RESOLVED[outcome]) return renderCompare(req, res, id, { status: 422, error: "Choose which version to keep." });
    res.redirect(303, `/admin/entries/${id}/conflicts?saved=${outcome}`);
  });

  return router;
}

module.exports = { createReviewRouter };
