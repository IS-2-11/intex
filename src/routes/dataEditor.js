// A-04 routes: /admin/data (allow-listed CRUD across reference & content tables).
//
// Stories and programs (business profiles) are different from the other tables (decision D-065):
// they use drafts + "Publish live" + version history (services/recordVersions.js) so that a save
// can never change the public site by itself. Their POSTs answer 303 and redirect back to the edit
// page (post/redirect/get), so refreshing never re-submits. Validation errors re-render with
// 422 so the typed values are kept. The other tables keep their original direct-save behavior.
"use strict";

const express = require("express");
const { requireRole, requirePublish, requireCsrf } = require("../middleware/auth");
const { createDataEditor } = require("../services/dataEditor");
const { createRecordVersions, isVersioned } = require("../services/recordVersions");
const { listPublishedBusinesses } = require("../services/publicImpact");
const { createBusinessPageDeletion } = require("../services/businessPageDeletion");
const { secondAdminRequired } = require("../services/siteText"); // deletion wording follows the second-admin switch
const { createRecordPhotos } = require("../services/recordPhotos");

const BUSINESS_PAGES_PATH = "/site-editor/business-pages";

// Success messages are picked from a fixed code in the URL, never from free text.
function noticeFor(query, label) {
  const v = /^\d{1,6}$/.test(String(query.v || "")) ? Number(query.v) : null;
  const from = /^\d{1,6}$/.test(String(query.from || "")) ? Number(query.from) : null;
  switch (query.done) {
    case "created": return `Saved as a hidden draft (version ${v}). It is not on the public website until you click Publish live.`;
    case "draft": return `Draft saved (version ${v}). The public website has not changed.`;
    case "published": return `Published version ${v}. It is now live on the website.`;
    case "restored": return `Version ${from} was copied into a new draft (version ${v}). The public website has not changed.`;
    case "deletion-requested": return secondAdminRequired() ? "Deletion requested. A different administrator must review it." : "Deletion requested. Approve it under Business page deletion requests.";
    case "deletion-approved": return "Business page deleted. Its program record and history are kept.";
    case "deletion-declined": return "Deletion declined. The business page was not changed.";
    case "unpublished": return `Taken off the public website. Your ${label} and its history are kept.`;
    default: return null;
  }
}

function createDataEditorRouter({ db, csrf }) {
  const router = express.Router();
  const admin = requireRole("admin");
  const read = requireRole("admin", "editor", "viewer");
  const write = requireRole("admin", "editor");
  const checkCsrf = requireCsrf(csrf);
  const editor = createDataEditor({ db });
  const records = createRecordVersions({ db });
  const deletions = createBusinessPageDeletion({ db });
  const recordPhotos = createRecordPhotos({ db });

  const notFound = (res) => res.status(404).render("errors/404", { title: "Not found", pageClass: "page-error" });
  const singular = (table) => (table === "story" ? "story" : "program");

  // Stories and Programs are also in the staff menu. Their "Records and lists" back link only shows
  // when the user came from Records & lists (?from=records), not from the menu (?from=menu). A
  // cookie remembers which way they came in, so the link stays right after edits and saves.
  const MENU_TABLES = ["story", "program"];
  const BACK_COOKIE = "srca_data_back";
  function showRecordsBack(req, res, tableName) {
    if (!MENU_TABLES.includes(tableName)) return true;
    const cookie = { path: "/admin/data", httpOnly: true, sameSite: "lax", secure: req.secure };
    if (req.query.from === "records") { res.cookie(BACK_COOKIE, tableName, cookie); return true; }
    if (req.query.from === "menu") { res.clearCookie(BACK_COOKIE, cookie); return false; }
    return req.cookies?.[BACK_COOKIE] === tableName;
  }

  async function renderTable(res, req, tableName, { status = 200, notice = null, error = null, editId = null, formValues = null, businessOnly = false } = {}) {
    const query = req.method === "GET" ? req.query : {};
    const data = await editor.loadTableView(tableName, businessOnly ? { ...query, f_program_type: "business" } : query, { businessOnly });
    if (!data) return notFound(res);
    const versioned = isVersioned(tableName);
    let editRow = editId ? data.rows.find((r) => r[data.def.pk] === editId) || null : null;
    let editView = null;
    let statusById = null;
    let def = data.def;
    if (versioned) {
      def = records.editableDef(tableName); // no Published / Status control on the form
      statusById = await records.statusById(tableName, data.rows);
      if (editId) {
        // The record may be older than the 100 rows the list shows, so load it directly.
        editView = await records.loadEditView(tableName, editId, data, { businessOnly });
        if (!editView) return notFound(res);
        editRow = editView.record;
        formValues = formValues || editView.form;
      }
    }
    const label = businessOnly ? "Business manager" : def.label;
    const publicBusiness = businessOnly && editView?.isLive
      ? (await listPublishedBusinesses(db)).find((b) => b.program_id === editId)
      : null;
    const deletionRequests = businessOnly ? await deletions.pendingRequests() : [];
    // Photo box on the edit form (public/js/record-photo.js): stories, and programs that are businesses.
    const photoKind = editRow && tableName === "story" ? "story" : editRow && editRow.program_type === "business" ? "business" : null;
    const recordPhoto = photoKind ? { kind: photoKind, id: editRow[data.def.pk], current: await recordPhotos.get(photoKind, editRow[data.def.pk]) } : null;
    res.status(status).render("admin/data-table", {
      title: label,
      ...data,
      def: businessOnly ? { ...def, label, fields: def.fields.filter((f) => f.name !== "program_type") } : def,
      businessOnly,
      deletionRequests,
      pendingDeletion: deletionRequests.find((request) => request.program_id === editId),
      actorId: req.user.user_id,
      filterFields: businessOnly ? data.filterFields.filter((f) => f.name !== "program_type") : data.filterFields,
      showRecordsBack: businessOnly || showRecordsBack(req, res, tableName),
      recordPath: businessOnly ? "/admin" + BUSINESS_PAGES_PATH : `/admin/data/${tableName}`,
      publicBusinessUrl: publicBusiness ? `/businesses/${publicBusiness.slug}` : null,
      versioned,
      statusById,
      editView,
      editRow,
      formValues,
      canWrite: ["admin", "editor"].includes(req.user.role_name),
      canPublish: req.user.can_publish === true,
      recordPhoto,
      notice: notice ?? (versioned ? noticeFor(req.query, businessOnly ? "business record" : singular(tableName)) : null),
      error,
    });
  }

  const backToEdit = (res, table, id, qs) => res.redirect(303, `/admin/data/${table}?${new URLSearchParams({ edit: String(id), ...qs })}`);

  router.get("/data", read, (req, res) => {
    res.render("admin/data-index", { title: "Records & lists", tables: editor.listTables() });
  });

  router.get("/data/:table", read, (req, res) => {
    const editId = /^\d{1,9}$/.test(String(req.query.edit || "")) ? Number(req.query.edit) : null;
    return renderTable(res, req, req.params.table, { editId });
  });

  // Wraps the versioned handlers: validation problems re-render the form with 422 and the typed values.
  // Runs the route only for stories/programs; `next("route")` hands every other table to the plain routes below
  // (checked first so the role and CSRF checks only run once).
  const versionedOnly = (req, res, next) => (isVersioned(req.params.table) ? next() : next("route"));
  const versionedRoute = (handler) => async (req, res) => {
    const table = req.params.table;
    const id = req.params.id !== undefined ? Number(req.params.id) : null;
    try {
      return await handler(req, res, table, id);
    } catch (err) {
      if (err instanceof editor.ValidationError) return renderTable(res, req, table, { status: 422, error: err.message, editId: id, formValues: req.body });
      throw err;
    }
  };
  const idOk = (req, res, next) => (/^\d{1,9}$/.test(req.params.id) ? next() : notFound(res));

  // The Site editor uses the same program drafts and audit trail as Records & lists.
  // This view is restricted to business records. Deletion is reviewed by another administrator.
  const businessOnly = { businessOnly: true };
  const renderBusinesses = (req, res, options = {}) => renderTable(res, req, "program", { ...options, ...businessOnly });
  const businessRoute = (handler) => async (req, res) => {
    const editId = req.params.id === undefined ? null : Number(req.params.id);
    const body = { ...req.body, program_type: "business" };
    try {
      const result = await handler(req, editId, body);
      if (result.notFound) return notFound(res);
      if (!result.ok) return renderBusinesses(req, res, { status: 422, editId, error: result.error });
      const edit = result.keepEdit === false ? {} : { edit: String(result.id ?? editId) };
      const query = new URLSearchParams({ ...edit, ...result.query });
      return res.redirect(303, `/admin${BUSINESS_PAGES_PATH}?${query}`);
    } catch (err) {
      if (!(err instanceof editor.ValidationError)) throw err;
      return renderBusinesses(req, res, { status: 422, editId, error: err.message, formValues: body });
    }
  };

  router.get(BUSINESS_PAGES_PATH, admin, (req, res) => {
    const editId = /^\d{1,9}$/.test(String(req.query.edit || "")) ? Number(req.query.edit) : null;
    return renderBusinesses(req, res, { editId });
  });
  router.post(BUSINESS_PAGES_PATH, admin, checkCsrf, businessRoute(async (req, id, body) => {
    const out = await records.createDraftRecord(req.user.user_id, "program", body);
    return { ...out, query: { done: "created", v: out.versionNum } };
  }));
  router.post(BUSINESS_PAGES_PATH + "/:id", admin, idOk, checkCsrf, businessRoute(async (req, id, body) => {
    const out = await records.saveDraft(req.user.user_id, "program", id, body, businessOnly);
    return { ...out, query: { done: "draft", v: out.versionNum } };
  }));
  router.post(BUSINESS_PAGES_PATH + "/:id/publish", admin, idOk, requirePublish, checkCsrf, businessRoute(async (req, id, body) => {
    const out = await records.publish(req.user.user_id, "program", id, { body, ...businessOnly });
    return { ...out, query: { done: "published", v: out.versionNum } };
  }));
  router.post(BUSINESS_PAGES_PATH + "/:id/request-deletion", admin, idOk, checkCsrf, businessRoute(async (req, id) => {
    const out = await deletions.request(req.user.user_id, id, req.body.reason);
    return { ...out, query: { done: "deletion-requested" } };
  }));
  const reviewDeletion = (approve) => businessRoute(async (req, id) => {
    const requestId = String(req.body.request_id ?? "");
    const out = await deletions.decide(req.user.user_id, id, requestId, approve);
    return { ...out, keepEdit: !approve, query: { done: approve ? "deletion-approved" : "deletion-declined" } };
  });
  router.post(BUSINESS_PAGES_PATH + "/:id/approve-deletion", admin, idOk, requirePublish, checkCsrf, reviewDeletion(true));
  router.post(BUSINESS_PAGES_PATH + "/:id/decline-deletion", admin, idOk, checkCsrf, reviewDeletion(false));
  router.post(BUSINESS_PAGES_PATH + "/:id/restore/:versionId", admin, idOk, checkCsrf, async (req, res) => {
    if (!/^\d{1,9}$/.test(req.params.versionId)) return notFound(res);
    return businessRoute(async (request, id) => {
      const out = await records.restore(request.user.user_id, "program", id, Number(request.params.versionId), businessOnly);
      return { ...out, query: { done: "restored", v: out.versionNum, from: out.restoredFrom } };
    })(req, res);
  });

  // Add a new story/program: saved as a hidden draft (version 1).
  router.post("/data/:table", versionedOnly, write, checkCsrf, versionedRoute(async (req, res, table) => {
    const out = await records.createDraftRecord(req.user.user_id, table, req.body);
    return backToEdit(res, table, out.id, { done: "created", v: out.versionNum });
  }));

  router.post("/data/:table/:id/publish", versionedOnly, idOk, write, requirePublish, checkCsrf, versionedRoute(async (req, res, table, id) => {
    const out = await records.publish(req.user.user_id, table, id, { body: req.body });
    if (out.notFound) return notFound(res);
    return backToEdit(res, table, id, { done: "published", v: out.versionNum });
  }));

  router.post("/data/:table/:id/publish/:versionId", versionedOnly, idOk, write, requirePublish, checkCsrf, versionedRoute(async (req, res, table, id) => {
    if (!/^\d{1,9}$/.test(req.params.versionId)) return notFound(res);
    const out = await records.publish(req.user.user_id, table, id, { versionId: Number(req.params.versionId) });
    if (out.notFound) return notFound(res);
    return backToEdit(res, table, id, { done: "published", v: out.versionNum });
  }));

  router.post("/data/:table/:id/restore/:versionId", versionedOnly, idOk, write, checkCsrf, versionedRoute(async (req, res, table, id) => {
    if (!/^\d{1,9}$/.test(req.params.versionId)) return notFound(res);
    const out = await records.restore(req.user.user_id, table, id, Number(req.params.versionId));
    if (out.notFound) return notFound(res);
    return backToEdit(res, table, id, { done: "restored", v: out.versionNum, from: out.restoredFrom });
  }));

  router.post("/data/:table/:id/unpublish", versionedOnly, idOk, write, requirePublish, checkCsrf, versionedRoute(async (req, res, table, id) => {
    const out = await records.unpublish(req.user.user_id, table, id);
    if (out.notFound) return notFound(res);
    if (!out.ok) return renderTable(res, req, table, { status: 422, error: out.error, editId: id });
    return backToEdit(res, table, id, { done: "unpublished" });
  }));

  router.post("/data/:table", write, checkCsrf, async (req, res) => {
    try {
      const out = await editor.createRow(req.user.user_id, req.params.table, req.body, { canPublish: req.user.can_publish === true });
      if (out.notFound) return notFound(res);
      if (out.forbidden) return renderTable(res, req, req.params.table, { status: 403, error: out.error, formValues: req.body });
      return renderTable(res, req, req.params.table, { status: 201, notice: `Record #${out.id} created.` });
    } catch (err) {
      if (err instanceof editor.ValidationError) return renderTable(res, req, req.params.table, { status: 422, error: err.message, formValues: req.body });
      throw err;
    }
  });

  // Save a story/program as a new draft version (never changes the live record).
  router.post("/data/:table/:id", versionedOnly, idOk, write, checkCsrf, versionedRoute(async (req, res, table, id) => {
    const out = await records.saveDraft(req.user.user_id, table, id, req.body);
    if (out.notFound) return notFound(res);
    return backToEdit(res, table, id, { done: "draft", v: out.versionNum });
  }));

  router.post("/data/:table/:id", write, checkCsrf, async (req, res) => {
    if (!/^\d{1,9}$/.test(req.params.id)) return notFound(res);
    const id = Number(req.params.id);
    try {
      const out = await editor.updateRow(req.user.user_id, req.params.table, id, req.body, { canPublish: req.user.can_publish === true });
      if (out.notFound) return notFound(res);
      if (out.forbidden) return renderTable(res, req, req.params.table, { status: 403, error: out.error, editId: id, formValues: req.body });
      return renderTable(res, req, req.params.table, { notice: `Record #${id} updated.` });
    } catch (err) {
      if (err instanceof editor.ValidationError) return renderTable(res, req, req.params.table, { status: 422, error: err.message, editId: id, formValues: req.body });
      throw err;
    }
  });

  router.post("/data/:table/:id/delete", write, checkCsrf, async (req, res) => {
    if (!/^\d{1,9}$/.test(req.params.id)) return notFound(res);
    const id = Number(req.params.id);
    try {
      const out = await editor.deleteRow(req.user.user_id, req.params.table, id);
      if (out.notFound) return notFound(res);
      return renderTable(res, req, req.params.table, { notice: `Record #${id} deleted.` });
    } catch (err) {
      if (err instanceof editor.ValidationError) return renderTable(res, req, req.params.table, { status: 422, error: err.message });
      throw err;
    }
  });

  return router;
}

module.exports = { createDataEditorRouter };
