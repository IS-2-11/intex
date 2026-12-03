// A-02 (site editing + how-to guide) and A-06 (backups note on admin help page).
// Every publish route enforces requirePublish (role.can_publish = true).
"use strict";

const express = require("express");
const { requireRole, requirePublish, requireCsrf } = require("../middleware/auth");
const { createContentService } = require("../services/content");

function createContentRouter({ db, csrf }) {
  const router = express.Router();
  const read = requireRole("admin", "editor", "viewer");
  const write = requireRole("admin", "editor");
  const checkCsrf = requireCsrf(csrf);
  const content = createContentService({ db });

  const notFound = (res) => res.status(404).render("errors/404", { title: "Not found", pageClass: "page-error" });

  router.get("/help", read, (req, res) => {
    res.render("admin/help", { title: "Staff how-to & backups" });
  });

  router.get("/content", read, async (req, res) => {
    const pages = await content.listPages();
    res.render("admin/content", { title: "Site content", pages });
  });

  router.get("/content/:slug", read, async (req, res) => {
    const data = await content.getPage(req.params.slug);
    if (!data) return notFound(res);
    res.render("admin/content-edit", {
      title: `Edit ${data.slug}`,
      ...data,
      canWrite: ["admin", "editor"].includes(req.user.role_name),
      canPublish: req.user.can_publish === true,
      notice: null,
      error: null,
    });
  });

  // Save a new draft version (editors and admins).
  router.post("/content/:slug/draft", write, checkCsrf, async (req, res) => {
    const result = await content.saveDraft(req.user.user_id, req.params.slug, {
      title: req.body.title,
      body: req.body.body,
    });
    const data = await content.getPage(req.params.slug);
    if (!data) return notFound(res);
    res.status(result.ok ? 200 : 422).render("admin/content-edit", {
      title: `Edit ${data.slug}`,
      ...data,
      canWrite: true,
      canPublish: req.user.can_publish === true,
      notice: result.ok ? `Draft version v${result.versionNum} saved.` : null,
      error: result.ok ? null : result.error,
    });
  });

  // Publish: requirePublish checks role.can_publish on the server, not just by hiding the button.
  router.post("/content/:slug/publish", requirePublish, checkCsrf, async (req, res) => {
    const result = await content.publishPage(req.user.user_id, req.params.slug, {
      title: req.body.title,
      body: req.body.body,
    });
    const data = await content.getPage(req.params.slug);
    if (!data) return notFound(res);
    res.status(result.ok ? 200 : 422).render("admin/content-edit", {
      title: `Edit ${data.slug}`,
      ...data,
      canWrite: true,
      canPublish: true,
      notice: result.ok ? `Published version v${result.versionNum} to the live site.` : null,
      error: result.ok ? null : result.error,
    });
  });

  // Restore an older version as a new draft (history is never deleted).
  router.post("/content/:slug/restore/:versionId", write, checkCsrf, async (req, res) => {
    const verId = Number(req.params.versionId);
    if (!Number.isInteger(verId)) return notFound(res);
    const result = await content.restoreVersion(req.user.user_id, req.params.slug, verId);
    if (result.notFound) return notFound(res);
    const data = await content.getPage(req.params.slug);
    res.render("admin/content-edit", {
      title: `Edit ${data.slug}`,
      ...data,
      canWrite: true,
      canPublish: req.user.can_publish === true,
      notice: `Restored version v${result.restoredFrom} into new draft v${result.versionNum}. Publish when ready.`,
      error: null,
    });
  });

  return router;
}

module.exports = { createContentRouter };
