// A-04 routes: /admin/data (allow-listed CRUD across reference & content tables).
"use strict";

const express = require("express");
const { requireRole, requireCsrf } = require("../middleware/auth");
const { createDataEditor } = require("../services/dataEditor");

// Viewers can browse; admins and editors can change rows. Every POST also needs a valid CSRF token.
function createDataEditorRouter({ db, csrf }) {
  const router = express.Router();
  const read = requireRole("admin", "editor", "viewer");
  const write = requireRole("admin", "editor");
  const checkCsrf = requireCsrf(csrf);
  const editor = createDataEditor({ db });

  const notFound = (res) => res.status(404).render("errors/404", { title: "Not found", pageClass: "page-error" });

  // Shared renderer for the table page: list of rows, optional edit form, and any notice/error.
  async function renderTable(res, req, tableName, { status = 200, notice = null, error = null, editId = null, formValues = null } = {}) {
    const data = await editor.loadTableView(tableName);
    if (!data) return notFound(res);
    const editRow = editId ? data.rows.find((r) => r[data.def.pk] === editId) || null : null;
    res.status(status).render("admin/data-table", {
      title: data.def.label,
      ...data,
      editRow,
      formValues,
      canWrite: ["admin", "editor"].includes(req.user.role_name),
      notice,
      error,
    });
  }

  router.get("/data", read, (req, res) => {
    res.render("admin/data-index", { title: "Records & lists", tables: editor.listTables() });
  });

  router.get("/data/:table", read, (req, res) => {
    const editId = /^\d{1,9}$/.test(String(req.query.edit || "")) ? Number(req.query.edit) : null;
    return renderTable(res, req, req.params.table, { editId });
  });

  // Create a row. The service validates against the table's allow-listed fields and audits the change;
  // fields that publish content need can_publish (out.forbidden).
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

  // Update a row (same validation and audit as create).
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

  // Delete a row. Validation errors here are usually foreign keys (the row is still in use).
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
