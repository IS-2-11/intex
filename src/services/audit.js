// P-04: one place that writes the audit trail (table audit_log). Pass a Knex transaction as `db`
// to make the log entry part of the same change.
//
// The table's `action` column only allows create/update/delete/publish/withdraw/export/login, so
// finer events (logout, mfa_reset, role_changed ...) go in `details.event`. Never put passwords,
// MFA secrets or codes in `details`.
"use strict";

async function audit(db, { userId = null, action, tableName = "staff_user", recordId = null, details = null }) {
  await db("audit_log").insert({
    user_id: userId,
    action,
    table_name: tableName,
    record_id: recordId,
    details: details ? JSON.stringify(details) : null,
  });
}

module.exports = { audit };
