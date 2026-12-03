// A-02 (site editing + how-to guide) and A-06 (backups note on admin help page).
// Saving drafts and restoring need role admin/editor; publishing also needs requirePublish
// (role.can_publish = true). Viewer and field roles get 403 on every POST here.
// Every successful POST answers 303 and redirects back to the edit page, so refreshing the page
// can never submit the form again (post/redirect/get). Validation errors re-render with 422 so the
// typed text is kept.
"use strict";

const express = require("express");
const { requireRole, requirePublish, requireCsrf } = require("../middleware/auth");
const { createContentService } = require("../services/content");

// Short success messages are chosen by a fixed code in the URL (never free text from the URL).
function noticeFor(query) {
  const v = /^\d{1,6}$/.test(String(query.v || "")) ? Number(query.v) : null;
  const from = /^\d{1,6}$/.test(String(query.from || "")) ? Number(query.from) : null;
  switch (query.done) {
    case "draft": return `Draft saved (version ${v}). The public website has not changed.`;
    case "published": return `Published version ${v}. It is now live on the website.`;
    case "restored": return `Version ${from} was copied into a new draft (version ${v}). The public website has not changed. Publish live when you are ready.`;
    default: return null;
  }
}

function createContentRouter({ db, csrf }) {
  const router = express.Router();
  const read = requireRole("admin", "editor", "viewer");
  const write = requireRole("admin", "editor");
  const checkCsrf = requireCsrf(csrf);
  const content = createContentService({ db });

  const notFound = (res) => res.status(404).render("errors/404", { title: "Not found", pageClass: "page-error" });
  const back = (res, slug, qs) => res.redirect(303, `/admin/content/${encodeURIComponent(slug)}?${new URLSearchParams(qs)}`);

  async function renderEdit(req, res, { status = 200, error = null, typed = null } = {}) {
    const data = await content.getPage(req.params.slug);
    if (!data) return notFound(res);
    res.status(status).render("admin/content-edit", {
      title: `Edit: ${data.label}`,
      ...data,
      // After a validation error, show what the person typed instead of the saved text.
      form: typed || data.form,
      canWrite: ["admin", "editor"].includes(req.user.role_name),
      canPublish: req.user.can_publish === true,
      notice: noticeFor(req.query),
      error,
    });
  }

  router.get("/help", read, (req, res) => {
    res.render("admin/help", { title: "Staff how-to & backups" });
  });

  router.get("/content", read, async (req, res) => {
    const pages = await content.listPages();
    res.render("admin/content", { title: "Site content", pages });
  });

  router.get("/content/:slug", read, (req, res) => renderEdit(req, res));

  router.post("/content/:slug/draft", write, checkCsrf, async (req, res) => {
    const result = await content.saveDraft(req.user.user_id, req.params.slug, { title: req.body.title, body: req.body.body });
    if (!result.ok) return renderEdit(req, res, { status: 422, error: result.error, typed: { title: req.body.title, body: req.body.body } });
    return back(res, req.params.slug, { done: "draft", v: result.versionNum });
  });

  // Publish the text currently in the edit form.
  router.post("/content/:slug/publish", write, requirePublish, checkCsrf, async (req, res) => {
    const result = await content.publishPage(req.user.user_id, req.params.slug, { title: req.body.title, body: req.body.body });
    if (!result.ok) return renderEdit(req, res, { status: 422, error: result.error, typed: { title: req.body.title, body: req.body.body } });
    return back(res, req.params.slug, { done: "published", v: result.versionNum });
  });

  // Publish one saved version (used by the history table).
  router.post("/content/:slug/publish/:versionId", write, requirePublish, checkCsrf, async (req, res) => {
    const verId = Number(req.params.versionId);
    if (!Number.isInteger(verId)) return notFound(res);
    const result = await content.publishPage(req.user.user_id, req.params.slug, { versionId: verId });
    if (result.notFound) return notFound(res);
    if (!result.ok) return renderEdit(req, res, { status: 422, error: result.error });
    return back(res, req.params.slug, { done: "published", v: result.versionNum });
  });

  router.post("/content/:slug/restore/:versionId", write, checkCsrf, async (req, res) => {
    const verId = Number(req.params.versionId);
    if (!Number.isInteger(verId)) return notFound(res);
    const result = await content.restoreVersion(req.user.user_id, req.params.slug, verId);
    if (result.notFound) return notFound(res);
    return back(res, req.params.slug, { done: "restored", v: result.versionNum, from: result.restoredFrom });
  });

  return router;
}

module.exports = { createContentRouter };
