// Staff CRM pages for inquiries (C-01 remainder, E-01):
//   GET  /admin/inquiries                 list (admin, editor, viewer), filter by status, paginated
//   GET  /admin/inquiries/:id             detail + email history
//   POST /admin/inquiries/:id/status      change status (admin, editor)
//   POST /admin/inquiries/:id/reply       queue a reply email (admin, editor)
// The field role gets 403 on all of them.
"use strict";

const express = require("express");
const { requireRole, requireCsrf } = require("../middleware/auth");
const { createCrm } = require("../services/crm");
const { cleanHeader } = require("../services/email");

const SUBJECT_MAX = 150;
const BODY_MAX = 5000;

function createCrmRouter({ db, csrf, mailer }) {
  const router = express.Router();
  const crm = createCrm({ db });
  const read = requireRole("admin", "editor", "viewer");
  const write = requireRole("admin", "editor");
  const checkCsrf = requireCsrf(csrf);
  const parseId = (req) => (/^\d{1,9}$/.test(req.params.id) ? Number(req.params.id) : null);

  const notFound = (res) => res.status(404).render("errors/404", { title: "Not found", pageClass: "page-error" });

  async function renderDetail(res, req, id, { status = 200, notice = null, error = null, form = {} } = {}) {
    const [inquiry, statuses] = await Promise.all([crm.getInquiry(id), crm.listStatuses()]);
    if (!inquiry) return notFound(res);
    res.status(status).render("admin/inquiry", {
      title: `Inquiry #${id}`, inquiry, statuses, notice, error,
      canWrite: ["admin", "editor"].includes(req.user.role_name),
      form: { subject: form.subject ?? `Re: ${inquiry.type_name} enquiry`, body: form.body ?? "" },
      limits: { SUBJECT_MAX, BODY_MAX },
    });
  }

  router.get("/inquiries", read, async (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : "";
    const page = parseInt(req.query.page, 10) || 1;
    const [list, statuses] = await Promise.all([crm.listInquiries({ status, page }), crm.listStatuses()]);
    res.render("admin/inquiries", { title: "Inquiries", ...list, statuses, status });
  });

  router.get("/inquiries/:id", read, async (req, res) => {
    const id = parseId(req);
    if (!id) return notFound(res);
    await renderDetail(res, req, id);
  });

  router.post("/inquiries/:id/status", write, checkCsrf, async (req, res) => {
    const id = parseId(req);
    if (!id) return notFound(res);
    const ok = await crm.setStatus(req.user.user_id, id, req.body.status_id);
    if (!ok) return renderDetail(res, req, id, { status: 422, error: "Choose a status from the list." });
    return renderDetail(res, req, id, { notice: "Status updated." });
  });

  router.post("/inquiries/:id/reply", write, checkCsrf, async (req, res) => {
    const id = parseId(req);
    if (!id) return notFound(res);
    const subject = cleanHeader(req.body.subject, 1000);
    const body = typeof req.body.body === "string" ? req.body.body.replace(/\r\n?/g, "\n").trim() : "";
    const form = { subject, body };
    if (!subject || subject.length > SUBJECT_MAX) return renderDetail(res, req, id, { status: 422, error: `Enter a subject (up to ${SUBJECT_MAX} characters).`, form });
    if (!body || body.length > BODY_MAX) return renderDetail(res, req, id, { status: 422, error: `Write a message (up to ${BODY_MAX} characters).`, form });
    const queued = await mailer.enqueueStaffReply({ actorId: req.user.user_id, inquiryId: id, subject, body });
    if (!queued) return notFound(res);
    mailer.kick();
    return renderDetail(res, req, id, { notice: "Reply queued. It will be sent in a moment; see the email history below for its status." });
  });

  return router;
}

module.exports = { createCrmRouter };
