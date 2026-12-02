// A-03 routes: /admin/consent (search, record, withdraw) and /photos/:id (public consent-gated photo serving).
"use strict";

const express = require("express");
const { requireRole, requireCsrf } = require("../middleware/auth");
const { createConsentService } = require("../services/consent");

function createConsentAdminRouter({ db, csrf }) {
  const router = express.Router();
  const read = requireRole("admin", "editor", "viewer");
  const write = requireRole("admin", "editor");
  const checkCsrf = requireCsrf(csrf);

  const renderPage = async (res, req, { query = "", status = 200, notice = null, error = null } = {}) => {
    const svc = createConsentService({ db });
    const rows = await svc.listConsents({ query });
    res.status(status).render("admin/consent", {
      title: "Consent management",
      rows,
      query,
      methods: svc.METHODS,
      canWrite: ["admin", "editor"].includes(req.user.role_name),
      notice,
      error,
    });
  };

  router.get("/consent", read, (req, res) => {
    const query = typeof req.query.q === "string" ? req.query.q : "";
    return renderPage(res, req, { query });
  });

  router.post("/consent", write, checkCsrf, async (req, res) => {
    const svc = createConsentService({ db });
    const out = await svc.createConsent(req.user.user_id, req.body);
    return renderPage(res, req, {
      status: out.ok ? 201 : 422,
      notice: out.ok ? `Consent #${out.consentId} recorded.` : null,
      error: out.ok ? null : out.error,
    });
  });

  router.post("/consent/:id/withdraw", write, checkCsrf, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(404).render("errors/404", { title: "Not found", pageClass: "page-error" });
    const svc = createConsentService({ db });
    const out = await svc.withdrawConsent(req.user.user_id, id, req.body.reason);
    if (out.notFound) return res.status(404).render("errors/404", { title: "Not found", pageClass: "page-error" });
    return renderPage(res, req, {
      notice: out.already ? "Consent was already withdrawn." : "Consent withdrawn. Linked photos and stories are now hidden from public pages.",
    });
  });

  return router;
}

function createPublicPhotoRouter({ db, storage }) {
  const router = express.Router();
  const svc = createConsentService({ db });

  router.get("/:id", async (req, res) => {
    if (!/^\d{1,9}$/.test(req.params.id)) return res.status(404).end();
    const row = await svc.getPhotoForServing(Number(req.params.id), req.user);
    if (!row) return res.status(404).end();
    const obj = await storage.get({ key: row.file_path });
    if (!obj) return res.status(404).end();
    res.set({
      "Content-Type": obj.contentType,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.send(obj.body);
  });

  return router;
}

module.exports = { createConsentAdminRouter, createPublicPhotoRouter };
