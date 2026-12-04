// Staff home, impact dashboard (P-05) with drill-down pages, user management (admin only), and audit log (admin only).
"use strict";

const express = require("express");
const { requireRole, requireCsrf } = require("../middleware/auth");
const { getStaffDashboard, getMetricBreakdown } = require("../services/metrics");
const { getTodo, isAllClear } = require("../services/todo");
const { getStaffFinancialOverview } = require("../services/financialReports");

const PAGE_SIZE = 50;

function createAdminRouter({ db, csrf, users, mailer, now = () => Date.now() }) {
  const router = express.Router();
  const staff = requireRole("admin", "editor", "viewer");
  const adminOnly = requireRole("admin");
  const checkCsrf = requireCsrf(csrf);

  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    res.locals.pageClass = "page-admin";
    next();
  });

  // Field staff have no CRM workspace: send them to the field app instead of a 403 page
  // (e.g. when they click the logo or an old bookmark). Other /admin pages still answer 403.
  router.get("/", (req, res, next) => (req.user?.role_name === "field" ? res.redirect(303, "/field") : next()));

  // Workspace home: the "Needs your attention" to-do list and the admin-count warning.
  router.get("/", staff, async (req, res) => {
    const [adminStatus, todo] = await Promise.all([
      req.user.role_name === "admin" ? users.adminStatus() : null,
      getTodo(db, req.user, new Date(now())),
    ]);
    res.render("admin/index", { title: "Staff area", adminStatus, todo, allClear: isAllClear(todo) });
  });

  // Program results page (approved field reports only).
  router.get("/reports", staff, async (req, res) => {
    const metrics = await getStaffDashboard(db, new Date(now()));
    res.render("admin/reports", {
      title: "Program results",
      metrics,
    });
  });

  // Drill-down behind a report card: what the number is made of (per program) and the most
  // recent approved reports that add to it. Unknown metric names get the normal 404 page.
  router.get("/reports/:metric", staff, async (req, res) => {
    const breakdown = await getMetricBreakdown(db, req.params.metric);
    if (!breakdown) return res.status(404).render("errors/404", { title: "Not found", pageClass: "page-error" });
    res.render("admin/report-metric", { title: breakdown.label, breakdown });
  });

  // Financial reports: one year's spending (vs the year before) and the annual documents checklist.
  router.get("/financial", staff, async (req, res) => {
    const finance = await getStaffFinancialOverview(db, req.query.year, new Date(now()));
    res.render("admin/financial", {
      title: "Financial reports",
      finance,
      canWrite: ["admin", "editor"].includes(req.user.role_name),
    });
  });

  // ---------- users ----------
  async function renderUsers(res, { status = 200, error = null, notice = null, created = null } = {}) {
    const [list, roles, adminStatus] = await Promise.all([users.list(), users.listRoles(), users.adminStatus()]);
    res.status(status).render("admin/users", { title: "Staff users", list, roles, adminStatus, error, notice, created });
  }

  router.get("/users", adminOnly, (req, res) => renderUsers(res));

  // Small wrapper for the user-management buttons: validates the :id, runs the action, then
  // re-renders the users page with a notice or the error message.
  const act = (fn, notice) => async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return renderUsers(res, { status: 404, error: "User not found." });
    try {
      const extra = await fn(req, id);
      return renderUsers(res, { notice, ...(extra || {}) });
    } catch (err) {
      if (err instanceof users.RuleError) return renderUsers(res, { status: 422, error: err.message });
      throw err;
    }
  };

  router.post("/users", adminOnly, checkCsrf, async (req, res) => {
    try {
      const r = await users.create(req.user.user_id, { email: req.body.email, firstName: req.body.first_name, lastName: req.body.last_name, roleId: req.body.role_id });
      return renderUsers(res, { status: 201, created: { email: String(req.body.email).trim().toLowerCase(), password: r.tempPassword } });
    } catch (err) {
      if (err instanceof users.RuleError) return renderUsers(res, { status: 422, error: err.message });
      throw err;
    }
  });

  router.post("/users/:id/role", adminOnly, checkCsrf, act((req, id) => users.changeRole(req.user.user_id, id, req.body.role_id), "Role updated."));
  router.post("/users/:id/deactivate", adminOnly, checkCsrf, act((req, id) => users.setActive(req.user.user_id, id, false), "User deactivated. Any open session ends on their next click."));
  router.post("/users/:id/reactivate", adminOnly, checkCsrf, act((req, id) => users.setActive(req.user.user_id, id, true), "User reactivated."));
  router.post("/users/:id/reset-mfa", adminOnly, checkCsrf, act(async (req, id) => { await users.resetMfa(req.user.user_id, id); mailer.notifyStaff(id, "mfa_reset", req.user.user_id); }, "Two-step sign in reset. They will set it up again at their next sign in."));
  router.post("/users/:id/reset-password", adminOnly, checkCsrf, act(async (req, id) => {
    const target = await users.findById(id);
    const password = await users.resetPassword(req.user.user_id, id);
    mailer.notifyStaff(id, "password_reset", req.user.user_id);
    return { notice: null, created: { email: target.email, password, reset: true } };
  }));

  // ---------- audit log (read only) ----------
  router.get("/audit", adminOnly, async (req, res) => {
    const page = Math.max(1, Math.min(100000, parseInt(req.query.page, 10) || 1));
    const [{ n }] = await db("audit_log").count({ n: "*" });
    const rows = await db("audit_log as a").leftJoin("staff_user as u", "u.user_id", "a.user_id")
      .select("a.audit_id", "a.occurred_at", "a.action", "a.table_name", "a.record_id", "a.details", "u.first_name", "u.last_name")
      .orderBy("a.audit_id", "desc").limit(PAGE_SIZE).offset((page - 1) * PAGE_SIZE);
    res.render("admin/audit", { title: "Audit log", rows, page, pages: Math.max(1, Math.ceil(Number(n) / PAGE_SIZE)), total: Number(n) });
  });

  return router;
}

module.exports = { createAdminRouter };
