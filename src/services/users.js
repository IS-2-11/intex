// Staff accounts: lookups and the admin operations (create, change role, deactivate, reset MFA,
// set password, set password from an invite link). Every change that matters also writes an audit row in the same transaction.
//
// Last-admin rule: the system must never be left with NO active admin (nobody could then manage
// users or reset MFA). MIN_ACTIVE_ADMINS is 1 as a hard stop; the admin page shows a warning
// while there are fewer than RECOMMENDED_ADMINS (2), because with a single admin a lost phone
// means someone has to use scripts/create-admin.js.
"use strict";

const crypto = require("node:crypto");
const { audit } = require("./audit");

const MIN_ACTIVE_ADMINS = 1;
const RECOMMENDED_ADMINS = 2;

class RuleError extends Error {} // a message that is safe to show to the admin

const normalizeEmail = (email) => String(email || "").trim().toLowerCase();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const baseSelect = (db) =>
  db("staff_user as u")
    .join("role as r", "r.role_id", "u.role_id")
    .select("u.user_id", "u.email", "u.first_name", "u.last_name", "u.is_active", "u.mfa_enabled", "u.last_login_at", "r.role_name", "r.can_publish", "u.role_id");

function createUsers({ db, passwords }) {
  const findByEmail = (email) => baseSelect(db).select("u.password_hash", "u.mfa_secret").whereRaw("lower(u.email) = ?", [normalizeEmail(email)]).first();
  const findById = (id) => baseSelect(db).select("u.password_hash", "u.mfa_secret").where("u.user_id", id).first();
  const listRoles = () => db("role").select("role_id", "role_name").orderBy("role_id");
  // Staff users list with optional search/filters (GET /admin/users?q=&role=&status=).
  // q matches first name, last name, "first last" or email, case-insensitive (ILIKE). % and _ in
  // what the user typed are escaped so they match literally, and every value is a bound parameter.
  const list = ({ q = "", role = "", status = "" } = {}) => {
    const query = baseSelect(db).orderBy([{ column: "u.is_active", order: "desc" }, { column: "u.last_name" }, { column: "u.first_name" }]);
    if (q) {
      const pattern = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      query.where((w) => w.where("u.email", "ilike", pattern).orWhere("u.first_name", "ilike", pattern).orWhere("u.last_name", "ilike", pattern)
        .orWhereRaw("(u.first_name || ' ' || u.last_name) ILIKE ?", [pattern]));
    }
    if (role) query.where("r.role_name", role);
    if (status === "active") query.where("u.is_active", true);
    if (status === "inactive") query.where("u.is_active", false);
    return query;
  };
  const countActiveAdmins = (q = db) => q("staff_user as u").join("role as r", "r.role_id", "u.role_id").where({ "r.role_name": "admin", "u.is_active": true }).count({ n: "*" }).first().then((r) => Number(r.n));

  // Random password: 18 chars, no look-alike characters. For a NEW user it is never shown to anyone;
  // it only fills password_hash until they choose their own password from the invite link.
  // "New temporary password" (resetPassword) still shows one to the admin.
  const tempPassword = () => {
    const chars = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    return Array.from(crypto.randomBytes(18), (b) => chars[b % chars.length]).join("");
  };

  // Runs `fn(trx)` after locking all admin rows, so two admins demoting each other at the same
  // moment can't both pass the "at least one admin left" check.
  async function withAdminLock(fn) {
    return db.transaction(async (trx) => {
      await trx("staff_user as u").join("role as r", "r.role_id", "u.role_id").where("r.role_name", "admin").forUpdate().select("u.user_id");
      return fn(trx);
    });
  }

  async function wouldRemoveLastAdmin(trx, target, { deactivate = false, newRoleName = null }) {
    if (!(target.role_name === "admin" && target.is_active)) return false;
    const stays = !deactivate && (newRoleName === null || newRoleName === "admin");
    if (stays) return false;
    return (await countActiveAdmins(trx)) - 1 < MIN_ACTIVE_ADMINS;
  }

  // Ends every signed-in session of a user (after a password change or reset), optionally keeping one.
  const revokeSessions = (userId, exceptSid = null) =>
    db.raw(`DELETE FROM "session" WHERE sess->>'userId' = ? AND sid <> ?`, [String(userId), exceptSid || ""]);

  return {
    revokeSessions,
    findByEmail, findById, listRoles, list, tempPassword, RuleError,
    async adminStatus() {
      const n = await countActiveAdmins();
      return { activeAdmins: n, warn: n < RECOMMENDED_ADMINS };
    },

    async create(actorId, { email, firstName, lastName, roleId }) {
      const e = normalizeEmail(email);
      const first = String(firstName || "").trim();
      const last = String(lastName || "").trim();
      if (!EMAIL_RE.test(e) || e.length > 254) throw new RuleError("Enter a valid email address.");
      if (!first || !last || first.length > 80 || last.length > 80) throw new RuleError("Enter a first and last name (up to 80 characters each).");
      const role = await db("role").where({ role_id: Number(roleId) || 0 }).first();
      if (!role) throw new RuleError("Choose a role.");
      if (await findByEmail(e)) throw new RuleError("A user with that email already exists.");
      const password = tempPassword();
      const hash = await passwords.hash(password);
      const id = await db.transaction(async (trx) => {
        const [row] = await trx("staff_user").insert({ email: e, first_name: first, last_name: last, role_id: role.role_id, password_hash: hash }).returning("user_id");
        await audit(trx, { userId: actorId, action: "create", recordId: row.user_id, details: { event: "user_created", role: role.role_name } });
        return row.user_id;
      });
      return { userId: id }; // the random password is deliberately not returned: the user gets an invite link
    },

    async changeRole(actorId, targetId, roleId) {
      return withAdminLock(async (trx) => {
        const target = await baseSelect(trx).where("u.user_id", targetId).first();
        const role = await trx("role").where({ role_id: Number(roleId) || 0 }).first();
        if (!target || !role) throw new RuleError("User or role not found.");
        if (role.role_id === target.role_id) return;
        if (await wouldRemoveLastAdmin(trx, target, { newRoleName: role.role_name })) throw new RuleError("There must always be at least one active admin. Make someone else an admin first.");
        await trx("staff_user").where({ user_id: targetId }).update({ role_id: role.role_id });
        await audit(trx, { userId: actorId, action: "update", recordId: targetId, details: { event: "role_changed", from: target.role_name, to: role.role_name } });
      });
    },

    async setActive(actorId, targetId, active) {
      return withAdminLock(async (trx) => {
        const target = await baseSelect(trx).where("u.user_id", targetId).first();
        if (!target) throw new RuleError("User not found.");
        if (target.is_active === active) return;
        if (!active && (await wouldRemoveLastAdmin(trx, target, { deactivate: true }))) throw new RuleError("There must always be at least one active admin. Make someone else an admin first.");
        await trx("staff_user").where({ user_id: targetId }).update({ is_active: active });
        await audit(trx, { userId: actorId, action: "update", recordId: targetId, details: { event: active ? "user_reactivated" : "user_deactivated" } });
      });
    },

    // No recovery codes (decision D-037): an admin clears the user's MFA and they enrol again at next sign-in.
    async resetMfa(actorId, targetId) {
      const n = await db.transaction(async (trx) => {
        const count = await trx("staff_user").where({ user_id: targetId }).update({ mfa_enabled: false, mfa_secret: null });
        if (count) await audit(trx, { userId: actorId, action: "update", recordId: targetId, details: { event: "mfa_reset" } });
        return count;
      });
      if (!n) throw new RuleError("User not found.");
    },

    // Admin sets a new temporary password for someone who forgot theirs.
    async resetPassword(actorId, targetId) {
      const password = tempPassword();
      const hash = await passwords.hash(password);
      const n = await db.transaction(async (trx) => {
        const count = await trx("staff_user").where({ user_id: targetId }).update({ password_hash: hash });
        if (count) await audit(trx, { userId: actorId, action: "update", recordId: targetId, details: { event: "password_reset_by_admin" } });
        return count;
      });
      if (!n) throw new RuleError("User not found.");
      await revokeSessions(targetId);
      return password;
    },

    // Sets the password from a one-time invite link (src/services/inviteLinks.js). The UPDATE only
    // matches while password_hash is still the one the link was signed over, so if two requests
    // race with the same link only the first one wins (single use even under concurrency).
    // Returns false if the link was already used or the account is no longer active.
    async setPasswordFromInvite(userId, oldHash, newPassword) {
      const hash = await passwords.hash(newPassword);
      const n = await db.transaction(async (trx) => {
        const count = await trx("staff_user").where({ user_id: userId, password_hash: oldHash, is_active: true }).update({ password_hash: hash });
        if (count) await audit(trx, { userId, action: "update", recordId: userId, details: { event: "password_set_from_invite" } });
        return count;
      });
      if (n) await revokeSessions(userId);
      return n > 0;
    },

    async changeOwnPassword(userId, newPassword, keepSid = null) {
      const hash = await passwords.hash(newPassword);
      await db.transaction(async (trx) => {
        await trx("staff_user").where({ user_id: userId }).update({ password_hash: hash });
        await audit(trx, { userId, action: "update", recordId: userId, details: { event: "password_changed" } });
      });
      await revokeSessions(userId, keepSid);
    },
  };
}

module.exports = { createUsers, normalizeEmail, RuleError, EMAIL_RE };
