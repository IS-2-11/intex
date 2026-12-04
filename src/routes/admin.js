// Staff home, impact dashboard (P-05) with drill-down pages, user management (admin only), and audit log (admin only).
"use strict";

const express = require("express");
const { requireRole, requireCsrf } = require("../middleware/auth");
const { getStaffDashboard, getMetricBreakdown } = require("../services/metrics");
const { getTodo, isAllClear } = require("../services/todo");
const { getStaffFinancialOverview } = require("../services/financialReports");

const PAGE_SIZE = 50;

function createAdminRouter({ db, csrf, users, mailer, inviteLinks, now = () => Date.now() }) {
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
  // Admins see and manage everyone. Staff (role_name 'editor') see only Viewer and Field staff
  // accounts, can add new ones, and can switch them between Viewer and Field staff. Deactivating
  // and resetting passwords or two-step sign in stay admin-only. Enforced here on the server; the
  // page only hides what a Staff user can't use.
  const manageUsers = requireRole("admin", "editor");
  const LIMITED_ROLES = ["viewer", "field"];
  const isAdmin = (req) => req.user.role_name === "admin";

  async function roleById(roleId) {
    return db("role").where({ role_id: Number(roleId) || 0 }).first("role_id", "role_name");
  }
  // Throws a RuleError (shown on the page as a 422) if a Staff user reaches outside their scope.
  async function checkScope(req, { targetId = null, roleId = null } = {}) {
    if (isAdmin(req)) return;
    const denied = new users.RuleError("Staff accounts can only manage Viewer and Field staff users.");
    if (roleId !== null) {
      const role = await roleById(roleId);
      if (!role || !LIMITED_ROLES.includes(role.role_name)) throw denied;
    }
    if (targetId !== null) {
      const target = await users.findById(targetId);
      if (!target || !LIMITED_ROLES.includes(target.role_name)) throw denied;
    }
  }

  // Search + filters for the Staff users page, read from the query string (GET form, like the
  // other staff lists). Only known values are kept; q is trimmed and capped at 100 characters.
  // The same query string is added to every action form on the page, so after "Change role" etc.
  // the page re-renders with the same search instead of jumping back to the full list.
  function userFilters(req) {
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
    const role = ["admin", "editor", "viewer", "field"].includes(req.query.role) ? req.query.role : "";
    const status = ["active", "inactive"].includes(req.query.status) ? req.query.status : "";
    const qs = new URLSearchParams(Object.entries({ q, role, status }).filter(([, v]) => v)).toString();
    return { q, role, status, qs: qs ? `?${qs}` : "" };
  }

  async function renderUsers(req, res, { status = 200, error = null, notice = null, created = null, addOpen = false } = {}) {
    const admin = isAdmin(req);
    const filters = userFilters(req);
    const [all, allRoles, adminStatus] = await Promise.all([users.list(filters), users.listRoles(), admin ? users.adminStatus() : { warn: false }]);
    const list = admin ? all : all.filter((u) => LIMITED_ROLES.includes(u.role_name));
    const roles = admin ? allRoles : allRoles.filter((r) => LIMITED_ROLES.includes(r.role_name));
    res.status(status).render("admin/users", { title: "Staff users", list, roles, adminStatus, error, notice, created, canManageAccounts: admin, addOpen, filters });
  }

  router.get("/users", manageUsers, (req, res) => renderUsers(req, res));

  // Small wrapper for the user-management buttons: validates the :id, runs the action, then
  // re-renders the users page with a notice or the error message.
  const act = (fn, notice) => async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return renderUsers(req, res, { status: 404, error: "User not found." });
    try {
      const extra = await fn(req, id);
      return renderUsers(req, res, { notice, ...(extra || {}) });
    } catch (err) {
      if (err instanceof users.RuleError) return renderUsers(req, res, { status: 422, error: err.message });
      throw err;
    }
  };

  // Emails a fresh one-time "choose your password" link and returns what the page should show:
  // { email, sent: true } when the email went out, or { email, link } so the admin can pass the
  // link on privately when email is off (dev, tests) or the send failed / SES sandbox refused it.
  // The link is only ever put on this one response page; it is not stored or logged.
  async function sendInvite(req, userId) {
    const target = await users.findById(userId);
    if (!target) throw new users.RuleError("User not found.");
    if (!target.is_active) throw new users.RuleError("Reactivate this user before sending an invite.");
    const link = inviteLinks.linkFor(target);
    const outcome = await mailer.sendStaffInvite({ userId, link, actorId: req.user.user_id });
    return outcome === "sent" ? { email: target.email, sent: true } : { email: target.email, link, outcome };
  }

  // New user: no password is shown any more. They get an invite email (sendInvite above).
  router.post("/users", manageUsers, checkCsrf, async (req, res) => {
    try {
      await checkScope(req, { roleId: req.body.role_id });
      const r = await users.create(req.user.user_id, { email: req.body.email, firstName: req.body.first_name, lastName: req.body.last_name, roleId: req.body.role_id });
      return renderUsers(req, res, { status: 201, created: { ...(await sendInvite(req, r.userId)), invite: true } });
    } catch (err) {
      if (err instanceof users.RuleError) return renderUsers(req, res, { status: 422, error: err.message, addOpen: true });
      throw err;
    }
  });

  router.post("/users/:id/role", manageUsers, checkCsrf, act(async (req, id) => {
    await checkScope(req, { targetId: id, roleId: req.body.role_id });
    await users.changeRole(req.user.user_id, id, req.body.role_id);
  }, "Role updated."));
  router.post("/users/:id/deactivate", adminOnly, checkCsrf, act((req, id) => users.setActive(req.user.user_id, id, false), "User deactivated. Any open session ends on their next click."));
  router.post("/users/:id/reactivate", adminOnly, checkCsrf, act((req, id) => users.setActive(req.user.user_id, id, true), "User reactivated."));
  router.post("/users/:id/reset-mfa", adminOnly, checkCsrf, act(async (req, id) => { await users.resetMfa(req.user.user_id, id); mailer.notifyStaff(id, "mfa_reset", req.user.user_id); }, "Two-step sign in reset. They will set it up again at their next sign in."));
  // "Resend invite": admin only (like the other sign-in resets). Works for any active user, e.g.
  // someone who never used their first link or who forgot their password.
  router.post("/users/:id/send-invite", adminOnly, checkCsrf, act(async (req, id) => ({ notice: null, created: { ...(await sendInvite(req, id)), invite: true, resend: true } })));
  router.post("/users/:id/reset-password", adminOnly, checkCsrf, act(async (req, id) => {
    const target = await users.findById(id);
    const password = await users.resetPassword(req.user.user_id, id);
    mailer.notifyStaff(id, "password_reset", req.user.user_id);
    return { notice: null, created: { email: target.email, password, reset: true } };
  }));

  // ---------- audit log (read only) ----------
  router.get("/audit", adminOnly, async (req, res) => {
    const [{ n }] = await db("audit_log").count({ n: "*" });
    const pages = Math.max(1, Math.ceil(Number(n) / PAGE_SIZE));
    const page = Math.min(pages, Math.max(1, parseInt(req.query.page, 10) || 1)); // past the end -> last page
    const rows = await db("audit_log as a").leftJoin("staff_user as u", "u.user_id", "a.user_id")
      .select("a.audit_id", "a.occurred_at", "a.action", "a.table_name", "a.record_id", "a.details", "u.first_name", "u.last_name")
      .orderBy("a.audit_id", "desc").limit(PAGE_SIZE).offset((page - 1) * PAGE_SIZE);
    res.render("admin/audit", { title: "Audit log", rows, page, pages, total: Number(n) });
  });

  return router;
}

module.exports = { createAdminRouter };
