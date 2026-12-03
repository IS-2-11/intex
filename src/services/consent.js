// A-03: Consent management, withdrawal, and photo publishability gating.
"use strict";

const { audit } = require("./audit");

const METHODS = ["verbal", "signed paper", "in-app"];

function createConsentService({ db }) {
  // Search consents by person name (or list the newest) for the admin consent page.
  async function listConsents({ query = "" } = {}) {
    const q = db("consent as c")
      .join("staff_user as u", "u.user_id", "c.recorded_by_user_id")
      .leftJoin("staff_user as w", "w.user_id", "c.withdrawn_by_user_id")
      .orderBy("c.consent_id", "desc")
      .limit(100)
      .select(
        "c.*",
        "u.first_name as recorded_first",
        "u.last_name as recorded_last",
        "w.first_name as withdrawn_first",
        "w.last_name as withdrawn_last"
      );
    const term = String(query || "").trim();
    if (term) {
      const like = `%${term}%`;
      q.where((b) => b.whereILike("c.person_first", like).orWhereILike("c.person_last", like));
    }
    const rows = await q;
    const ids = rows.map((r) => r.consent_id);
    let photoCounts = new Map();
    if (ids.length) {
      const pc = await db("photo_consent").whereIn("consent_id", ids).groupBy("consent_id").select("consent_id", db.raw("COUNT(*)::int AS n"));
      photoCounts = new Map(pc.map((r) => [r.consent_id, Number(r.n)]));
    }
    return rows.map((r) => ({ ...r, photoCount: photoCounts.get(r.consent_id) || 0 }));
  }

  // Record a new consent after validating the person, method and scope.
  async function createConsent(actorId, input) {
    const personFirst = String(input.person_first || "").trim();
    const personLast = String(input.person_last || "").trim();
    const isMinor = input.is_minor === "1" || input.is_minor === "on" || input.is_minor === true;
    const guardianFirst = String(input.guardian_first || "").trim() || null;
    const guardianLast = String(input.guardian_last || "").trim() || null;
    const guardianRel = String(input.guardian_relationship || "").trim() || null;
    const method = String(input.consent_method || "").trim();

    if (!personFirst || !personLast || personFirst.length > 80 || personLast.length > 80) {
      return { ok: false, error: "Person first and last name are required (up to 80 characters each)." };
    }
    if (!METHODS.includes(method)) return { ok: false, error: "Choose a valid consent method." };
    if (isMinor && (!guardianFirst || !guardianLast)) {
      return { ok: false, error: "Guardian first and last name are required for a minor." };
    }

    return db.transaction(async (trx) => {
      const [row] = await trx("consent").insert({
        person_first: personFirst,
        person_last: personLast,
        is_minor: isMinor,
        guardian_first: isMinor ? guardianFirst : null,
        guardian_last: isMinor ? guardianLast : null,
        guardian_relationship: isMinor ? guardianRel : null,
        consent_method: method,
        recorded_by_user_id: actorId,
      }).returning("consent_id");
      await audit(trx, {
        userId: actorId,
        action: "create",
        tableName: "consent",
        recordId: row.consent_id,
        details: { event: "consent_recorded", is_minor: isMinor, method },
      });
      return { ok: true, consentId: row.consent_id };
    });
  }

  // Withdraw a consent in one transaction: mark it withdrawn, unpublish linked photos and stories, audit.
  async function withdrawConsent(actorId, consentId, reasonRaw) {
    const reason = String(reasonRaw || "").trim() || "Withdrawn at person or guardian request";
    return db.transaction(async (trx) => {
      const row = await trx("consent").where({ consent_id: consentId }).forUpdate().first();
      if (!row) return { ok: false, notFound: true };
      if (row.withdrawn_at) return { ok: true, already: true };
      const now = new Date();
      await trx("consent").where({ consent_id: consentId }).update({
        withdrawn_at: now,
        withdrawn_by_user_id: actorId,
        withdrawal_reason: reason.slice(0, 500),
      });
      // Also withdraw any stories linked to this consent so they disappear from public pages immediately.
      const linkedStories = await trx("story_consent").where({ consent_id: consentId }).pluck("story_id");
      if (linkedStories.length) {
        await trx("story").whereIn("story_id", linkedStories).update({ status: "withdrawn", withdrawn_at: now });
      }
      await audit(trx, {
        userId: actorId,
        action: "withdraw",
        tableName: "consent",
        recordId: consentId,
        details: { event: "consent_withdrawn", stories_withdrawn: linkedStories.length },
      });
      return { ok: true, storiesWithdrawn: linkedStories.length };
    });
  }

  // Decides whether a photo may be shown: it must be fully uploaded, and either publishable (consent
  // given and not withdrawn) or requested by signed-in staff.
  async function getPhotoForServing(photoId, user) {
    const row = await db("photo as p")
      .join("photo_publishable as pp", "pp.photo_id", "p.photo_id")
      .where("p.photo_id", photoId)
      .first("p.photo_id", "p.file_path", "p.upload_status", "pp.is_publishable");
    if (!row || row.upload_status !== "uploaded") return null;
    const isStaffViewer = Boolean(user && ["admin", "editor", "viewer"].includes(user.role_name));
    if (!row.is_publishable && !isStaffViewer) return null;
    return row;
  }

  return { listConsents, createConsent, withdrawConsent, getPhotoForServing, METHODS };
}

module.exports = { createConsentService };
