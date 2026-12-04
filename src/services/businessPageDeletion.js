// Business deletion is a page operation. Keep the program, linked reports, and version history.
// The append-only audit trail stores each request and decision. Serialize them with program
// publishing by locking the program row before examining or changing the page's state.
"use strict";

const { audit } = require("./audit");
const { secondAdminRequired } = require("./siteText"); // same switch as the Site editor (off unless SITE_REQUIRE_SECOND_ADMIN=1)

const REQUESTED = "business_page_delete_requested";
const APPROVED = "business_page_delete_approved";
const DECLINED = "business_page_delete_declined";

function latestDeletion(db, id) {
  return db("audit_log").where({ table_name: "program", record_id: id })
    .whereRaw("details->>'event' IN (?, ?, ?)", [REQUESTED, APPROVED, DECLINED])
    .orderBy("audit_id", "desc").first("audit_id", "user_id", "details");
}

function withoutDeletedBusinessPages(db, query) {
  return query.whereNotExists(db("audit_log").select(db.raw("1"))
    .where({ table_name: "program", action: "delete" })
    .whereColumn("audit_log.record_id", "program.program_id")
    .whereRaw("details->>'event' = ?", [APPROVED]));
}

function deletionPublishError(state) {
  if (state?.details.event === REQUESTED) return "Resolve the pending business page deletion before publishing changes.";
  if (state?.details.event === APPROVED) return "This business page has been deleted and cannot be published.";
  return null;
}

function createBusinessPageDeletion({ db }) {
  async function pendingRequests() {
    const latest = db("audit_log").where({ table_name: "program" })
      .whereRaw("details->>'event' IN (?, ?, ?)", [REQUESTED, APPROVED, DECLINED])
      .distinctOn("record_id").orderBy("record_id").orderBy("audit_id", "desc")
      .select("record_id", "audit_id", "user_id", "details").as("deletion");
    return db.from(latest)
      .join("program as p", "p.program_id", "deletion.record_id")
      .join("staff_user as u", "u.user_id", "deletion.user_id")
      .where("p.program_type", "business")
      .whereRaw("deletion.details->>'event' = ?", [REQUESTED])
      .orderBy("deletion.audit_id")
      .select("p.program_id", "p.program_name", "p.is_published", "deletion.audit_id", "deletion.user_id",
        "deletion.details", "u.first_name", "u.last_name");
  }

  function withBusiness(id, fn) {
    return db.transaction(async (trx) => {
      const business = await trx("program").where({ program_id: id, program_type: "business" }).forUpdate().first("program_id");
      if (!business) return { notFound: true };
      return fn(trx, await latestDeletion(trx, id));
    });
  }

  function request(actorId, id, reason) {
    const note = String(reason ?? "").trim().slice(0, 500);
    return withBusiness(id, async (trx, latest) => {
      const error = deletionPublishError(latest);
      if (error) return { error: latest.details.event === REQUESTED ? "A deletion request is already waiting for review." : error };
      await audit(trx, { userId: actorId, action: "update", tableName: "program", recordId: id, details: { event: REQUESTED, note } });
      return { ok: true };
    });
  }

  function decide(actorId, id, requestId, approve) {
    return withBusiness(id, async (trx, latest) => {
      if (latest?.details.event !== REQUESTED || String(latest.audit_id) !== requestId) {
        return { error: "This deletion request is no longer waiting for review." };
      }
      if (secondAdminRequired() && Number(latest.user_id) === Number(actorId)) {
        return { error: "A different administrator must review this deletion request." };
      }
      if (approve) await trx("program").where({ program_id: id }).update({ is_published: false });
      await audit(trx, {
        userId: actorId, action: approve ? "delete" : "update", tableName: "program", recordId: id,
        details: { event: approve ? APPROVED : DECLINED, request_id: requestId, requested_by: latest.user_id },
      });
      return { ok: true };
    });
  }

  return { pendingRequests, request, decide };
}

module.exports = { createBusinessPageDeletion, latestDeletion, withoutDeletedBusinessPages, deletionPublishError };
