// Staff Home "Needs your attention" list (GET /admin). Counts only things someone has to act on:
// inquiries without a reply (overdue, assigned to me, unassigned), field reports waiting for review
// or sent back, sync conflicts (admins), drafts not yet published (admins/editors) and missing
// annual financial documents. Program numbers (people served...) live on Program results instead.
"use strict";

const { isOverdueInquiry } = require("./businessDays");
const { ANNUAL_SECTIONS } = require("./financialReports"); // the annual documents expected for each year

const DAY_MS = 24 * 60 * 60 * 1000;
const daysSince = (date, now) => (date ? Math.max(0, Math.floor((now - new Date(date)) / DAY_MS)) : null);

// Records whose NEWEST content_version is a draft: saved but not on the public website yet.
async function countWaitingDrafts(db, key) {
  const row = await db
    .from(db("content_version").whereNotNull(key).distinctOn(key).select(key, "status").orderBy([{ column: key }, { column: "version_num", order: "desc" }]).as("newest"))
    .where("newest.status", "draft")
    .count({ n: "*" })
    .first();
  return Number(row?.n || 0);
}

async function getTodo(db, user, now = new Date()) {
  const role = user.role_name;
  const canWrite = role === "admin" || role === "editor";
  const reportYear = now.getUTCFullYear() - 1; // annual documents are for the last finished year

  const [unanswered, statusRows, oldestPending, conflicts, drafts, yearDocs] = await Promise.all([
    db("inquiry as i")
      .join("contact as c", "c.contact_id", "i.contact_id")
      .where("i.is_spam", false)
      .whereNull("i.first_response_at")
      .select("i.inquiry_id", "i.submitted_at", "i.first_response_at", "i.is_spam", "c.owner_user_id"),
    db("field_entry as e")
      .join("review_status as s", "s.review_status_id", "e.review_status_id")
      .groupBy("s.status_name")
      .select("s.status_name", db.raw("count(*)::int as n")),
    db("field_entry as e")
      .join("review_status as s", "s.review_status_id", "e.review_status_id")
      .where("s.status_name", "Pending")
      .min({ at: "e.synced_at" })
      .first(),
    role === "admin"
      ? db("entry_version").where({ is_conflict: true }).whereNull("is_chosen").countDistinct({ n: "entry_id" }).first()
      : null,
    canWrite
      ? Promise.all(["page_id", "story_id", "program_id"].map((key) => countWaitingDrafts(db, key)))
      : null,
    db("document as d")
      .join("doc_type as t", "t.doc_type_id", "d.doc_type_id")
      .where({ "d.is_published": true, "d.period_year": reportYear })
      .select("t.type_name"),
  ]);

  const overdue = unanswered.filter((r) => isOverdueInquiry(r, now));
  const oldestUnanswered = unanswered.reduce((min, r) => (!min || new Date(r.submitted_at) < min ? new Date(r.submitted_at) : min), null);
  const byStatus = Object.fromEntries(statusRows.map((r) => [r.status_name, Number(r.n)]));
  const publishedTypes = new Set(yearDocs.map((d) => d.type_name));

  return {
    canWrite,
    inquiries: {
      overdue: overdue.length,
      awaiting: unanswered.length,
      mine: unanswered.filter((r) => r.owner_user_id === user.user_id).length,
      unassigned: unanswered.filter((r) => r.owner_user_id === null).length,
      oldestDays: daysSince(oldestUnanswered, now),
    },
    fieldReports: {
      pending: byStatus.Pending || 0,
      needsUpdate: byStatus["Needs update"] || 0,
      oldestPendingDays: daysSince(oldestPending?.at, now),
      conflicts: conflicts ? Number(conflicts.n || 0) : null, // null = not shown to this role
    },
    drafts: drafts ? { pages: drafts[0], stories: drafts[1], programs: drafts[2] } : null,
    finance: {
      year: reportYear,
      missing: ANNUAL_SECTIONS.filter((d) => !d.types.some((t) => publishedTypes.has(t))).map((d) => d.title),
    },
  };
}

// True when nothing on the list needs anyone's attention ("All caught up").
function isAllClear(todo) {
  const draftCount = todo.drafts ? todo.drafts.pages + todo.drafts.stories + todo.drafts.programs : 0;
  return !todo.inquiries.awaiting && !todo.fieldReports.pending && !todo.fieldReports.needsUpdate &&
    !todo.fieldReports.conflicts && !draftCount && !todo.finance.missing.length;
}

module.exports = { getTodo, isAllClear };
