// Staff CRM pages for inquiries (C-01..C-04, E-01):
//   GET  /admin/inquiries                  list with status/type/pillar/owner/overdue/awaiting filters
//   GET  /admin/inquiries/export.csv       admin-only audited CSV export
//   GET  /admin/inquiries/:id              detail + owner + notes + additional contacts + emails
//   POST /admin/inquiries/:id/status       change CRM status (admin, editor)
//   POST /admin/inquiries/:id/owner        assign owner + notify owner (admin, editor)
//   POST /admin/inquiries/:id/notes        add timeline note (admin, editor)
//   POST /admin/inquiries/:id/contacts     add additional contact (admin, editor)
//   POST /admin/inquiries/:id/reply        queue reply email (admin, editor)
//   POST /admin/inquiries/:id/triage/run     re-run AI triage (admin, editor)
//   POST /admin/inquiries/:id/triage/accept  apply the suggested type/pillar/spam/owner (admin, editor)
//   POST /admin/inquiries/:id/triage/change  apply staff's own values and record triage_override rows
//   POST /admin/inquiries/:id/draft          generate a draft reply into the reply box (never sends)
"use strict";

const express = require("express");
const { requireRole, requireCsrf } = require("../middleware/auth");
const { createCrm } = require("../services/crm");
const { cleanHeader } = require("../services/email");
const { audit } = require("../services/audit");

const SUBJECT_MAX = 150;
const BODY_MAX = 5000;

// Neutralizes spreadsheet formula injection (=, +, -, @, tab, CR) before RFC-4180 quoting.
function csvCell(v) {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

function readFilters(query) {
  return {
    status: typeof query.status === "string" ? query.status : "",
    type: typeof query.type === "string" ? query.type : "",
    pillar: typeof query.pillar === "string" ? query.pillar : "",
    owner: typeof query.owner === "string" ? query.owner : "",
    overdue: query.overdue === "1" || query.overdue === "true",
    awaiting: query.awaiting === "1" || query.awaiting === "true", // no staff reply yet (any age)
  };
}

function createCrmRouter({ db, csrf, mailer, triage, now = () => Date.now() }) {
  const router = express.Router();
  const crm = createCrm({ db, now });
  const read = requireRole("admin", "editor", "viewer");
  const write = requireRole("admin", "editor");
  const adminOnly = requireRole("admin");
  const checkCsrf = requireCsrf(csrf);
  const parseId = (req) => (/^\d{1,9}$/.test(req.params.id) ? Number(req.params.id) : null);

  const notFound = (res) => res.status(404).render("errors/404", { title: "Not found", pageClass: "page-error" });

  // Progressive-enhancement helper: public/js/crm-inquiry.js sets X-Requested-With: fetch and
  // Accept: application/json so CRM actions update the page in place, while plain form posts still
  // get full server-rendered HTML.
  const wantsJson = (req) => req.get("x-requested-with") === "fetch" || String(req.get("accept") || "").includes("application/json");

  async function sendJsonState(res, id, { status = 200, ok = true, notice = null, error = null, draft = null } = {}) {
    if (!ok) return res.status(status).json({ ok: false, error });
    const [inquiry, suggestion] = await Promise.all([crm.getInquiry(id), triage.getLatest(id)]);
    if (!inquiry) return res.status(404).json({ ok: false, error: "Inquiry not found." });
    return res.status(status).json({ ok: true, notice, inquiry, suggestion, draft });
  }

  async function renderDetail(res, req, id, { status = 200, notice = null, error = null, form = {}, draft = null } = {}) {
    const [inquiry, filters, suggestion] = await Promise.all([crm.getInquiry(id), crm.listFilters(), triage.getLatest(id)]);
    if (!inquiry) return notFound(res);
    res.status(status).render("admin/inquiry", {
      title: `Inquiry #${id}`,
      inquiry,
      statuses: filters.statuses,
      staff: filters.staff,
      types: filters.types,
      pillars: filters.pillars,
      suggestion,
      aiMode: triage ? res.app.get("config").ai.provider : "off",
      draft, // { source: "ai" | "template", draftId } when this page was just produced by "Generate draft reply"
      notice,
      error,
      canWrite: ["admin", "editor"].includes(req.user.role_name),
      form: { subject: form.subject ?? `Re: ${inquiry.type_name} enquiry`, body: form.body ?? "", draftId: form.draftId ?? "" },
      limits: { SUBJECT_MAX, BODY_MAX },
    });
  }

  router.get("/inquiries", read, async (req, res) => {
    const filters = readFilters(req.query);
    const page = parseInt(req.query.page, 10) || 1;
    const [list, options] = await Promise.all([crm.listInquiries({ ...filters, page }), crm.listFilters()]);
    res.render("admin/inquiries", { title: "Inquiries", ...list, ...options, filters, status: filters.status });
  });

  // Registered before :id so "export.csv" never matches :id. Admin only + audited.
  router.get("/inquiries/export.csv", adminOnly, async (req, res) => {
    const filters = readFilters(req.query);
    const rows = await crm.listExportRows(filters);
    await audit(db, {
      userId: req.user.user_id,
      action: "export",
      tableName: "inquiry",
      recordId: null,
      details: { event: "crm_csv_export", row_count: rows.length, filters },
    });
    const header = [
      "inquiry_id", "submitted_at", "type", "status", "overdue_5_bdays", "owner",
      "first_name", "last_name", "email", "phone", "organization", "country", "state_region",
      "giving_range", "first_response_at", "source_page",
    ];
    const lines = [
      header.map(csvCell).join(","),
      ...rows.map((r) => [
        r.inquiry_id,
        new Date(r.submitted_at).toISOString(),
        r.type_name,
        r.status_name,
        r.isOverdue ? "yes" : "no",
        r.owner_first_name ? `${r.owner_first_name} ${r.owner_last_name}` : "",
        r.first_name,
        r.last_name,
        r.email,
        r.phone || "",
        r.org_name || "",
        r.country_name || "",
        r.state_region || "",
        r.range_label || "",
        r.first_response_at ? new Date(r.first_response_at).toISOString() : "",
        r.source_page,
      ].map(csvCell).join(",")),
    ];
    res.set({
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="inquiries.csv"',
      "Cache-Control": "no-store",
    });
    res.send(lines.join("\r\n") + "\r\n");
  });

  router.get("/inquiries/:id", read, async (req, res) => {
    const id = parseId(req);
    if (!id) return notFound(res);
    await renderDetail(res, req, id);
  });

  router.post("/inquiries/:id/status", write, checkCsrf, async (req, res) => {
    const id = parseId(req);
    if (!id) return wantsJson(req) ? res.status(404).json({ ok: false, error: "Not found." }) : notFound(res);
    const ok = await crm.setStatus(req.user.user_id, id, req.body.status_id);
    if (!ok) {
      return wantsJson(req)
        ? sendJsonState(res, id, { status: 422, ok: false, error: "Choose a status from the list." })
        : renderDetail(res, req, id, { status: 422, error: "Choose a status from the list." });
    }
    return wantsJson(req) ? sendJsonState(res, id, { notice: "Status updated." }) : renderDetail(res, req, id, { notice: "Status updated." });
  });

  router.post("/inquiries/:id/owner", write, checkCsrf, async (req, res) => {
    const id = parseId(req);
    if (!id) return wantsJson(req) ? res.status(404).json({ ok: false, error: "Not found." }) : notFound(res);
    const resOwner = await crm.setOwner(req.user.user_id, id, req.body.owner_user_id);
    if (resOwner.notFound) return wantsJson(req) ? res.status(404).json({ ok: false, error: "Not found." }) : notFound(res);
    if (!resOwner.ok) {
      return wantsJson(req)
        ? sendJsonState(res, id, { status: 422, ok: false, error: resOwner.error })
        : renderDetail(res, req, id, { status: 422, error: resOwner.error });
    }
    if (resOwner.changed && resOwner.ownerUserId) {
      mailer.notifyInquiryOwner({ ownerUserId: resOwner.ownerUserId, inquiryId: id, actorId: req.user.user_id });
    }
    const notice = resOwner.ownerUserId ? "Owner assigned and notified." : "Owner unassigned.";
    return wantsJson(req) ? sendJsonState(res, id, { notice }) : renderDetail(res, req, id, { notice });
  });

  router.post("/inquiries/:id/notes", write, checkCsrf, async (req, res) => {
    const id = parseId(req);
    if (!id) return notFound(res);
    const resNote = await crm.addNote(req.user.user_id, id, req.body.note_text);
    if (resNote.notFound) return notFound(res);
    if (!resNote.ok) return renderDetail(res, req, id, { status: 422, error: resNote.error });
    return renderDetail(res, req, id, { notice: "Note added." });
  });

  router.post("/inquiries/:id/contacts", write, checkCsrf, async (req, res) => {
    const id = parseId(req);
    if (!id) return notFound(res);
    const resContact = await crm.addAdditionalContact(req.user.user_id, id, {
      firstName: req.body.first_name,
      lastName: req.body.last_name,
      email: req.body.email,
      phone: req.body.phone,
      roleTitle: req.body.role_title,
    });
    if (resContact.notFound) return notFound(res);
    if (!resContact.ok) return renderDetail(res, req, id, { status: 422, error: resContact.error });
    return renderDetail(res, req, id, { notice: "Additional contact added." });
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
    // If the text began as an AI draft, remember the approved wording and who approved it.
    await triage.recordDraftUse(req.user.user_id, id, req.body.draft_id, body);
    mailer.kick();
    return renderDetail(res, req, id, { notice: "Reply queued. It will be sent in a moment; see the email history below for its status." });
  });

  // ---- AI triage: suggestions only; staff decide ----
  router.post("/inquiries/:id/triage/run", write, checkCsrf, async (req, res) => {
    const id = parseId(req);
    if (!id) return wantsJson(req) ? res.status(404).json({ ok: false, error: "Not found." }) : notFound(res);
    const out = await triage.runTriage(id).catch(() => null);
    if (!out || out.skipped) {
      const error = "AI triage is switched off, so there is nothing to run.";
      return wantsJson(req) ? sendJsonState(res, id, { status: 422, ok: false, error }) : renderDetail(res, req, id, { status: 422, error });
    }
    const notice = "Triage re-run. The updated suggestion is shown below.";
    return wantsJson(req) ? sendJsonState(res, id, { notice }) : renderDetail(res, req, id, { notice });
  });

  router.post("/inquiries/:id/triage/accept", write, checkCsrf, async (req, res) => {
    const id = parseId(req);
    if (!id) return wantsJson(req) ? res.status(404).json({ ok: false, error: "Not found." }) : notFound(res);
    const out = await triage.accept(req.user.user_id, id);
    if (!out.ok) {
      return wantsJson(req) ? sendJsonState(res, id, { status: 422, ok: false, error: out.error }) : renderDetail(res, req, id, { status: 422, error: out.error });
    }
    const notice = "Suggestion accepted and applied.";
    return wantsJson(req) ? sendJsonState(res, id, { notice }) : renderDetail(res, req, id, { notice });
  });

  router.post("/inquiries/:id/triage/change", write, checkCsrf, async (req, res) => {
    const id = parseId(req);
    if (!id) return wantsJson(req) ? res.status(404).json({ ok: false, error: "Not found." }) : notFound(res);
    const num = (v) => (/^\d{1,9}$/.test(String(v || "")) ? Number(v) : null);
    const out = await triage.change(req.user.user_id, id, {
      typeId: num(req.body.type_id), pillarId: num(req.body.pillar_id), ownerId: num(req.body.owner_user_id),
      spam: req.body.spam === "on" || req.body.spam === "true",
    });
    if (!out.ok) {
      return wantsJson(req) ? sendJsonState(res, id, { status: 422, ok: false, error: out.error }) : renderDetail(res, req, id, { status: 422, error: out.error });
    }
    const notice = "Your changes were applied and recorded.";
    return wantsJson(req) ? sendJsonState(res, id, { notice }) : renderDetail(res, req, id, { notice });
  });

  // The ONLY place a draft is generated: an explicit click. It fills the reply box and does not send;
  // a person must still press "Send reply".
  router.post("/inquiries/:id/draft", write, checkCsrf, async (req, res) => {
    const id = parseId(req);
    if (!id) return wantsJson(req) ? res.status(404).json({ ok: false, error: "Not found." }) : notFound(res);
    const d = await triage.generateDraft(req.user.user_id, id);
    if (!d) return wantsJson(req) ? res.status(404).json({ ok: false, error: "Not found." }) : notFound(res);
    const notice = d.source === "ai"
      ? "AI draft (GLM 5) added to the reply box. Read it, edit it and only then press Send reply."
      : "AI is unavailable, so a simple template reply was added to the reply box. Edit it before sending.";
    if (wantsJson(req)) {
      return sendJsonState(res, id, { notice, draft: { source: d.source, draftId: d.draftId ?? null, text: d.text } });
    }
    return renderDetail(res, req, id, { notice, form: { body: d.text, draftId: d.draftId ?? "" }, draft: { source: d.source, draftId: d.draftId } });
  });

  return router;
}

module.exports = { createCrmRouter, csvCell };
