// A-01: the review queue. Field entries arrive as "Pending"; only entries a person approved may feed
// public pages, so every way an entry's status can change on the office side lives in this file.
"use strict";

const { audit } = require("./audit");
const { ENTRY_TYPE_METRICS, MAX_METRIC, latestAllowedDate, validDate } = require("../validation/fieldEntry");

const PAGE_SIZE = 25;
const NOTE_MAX = 2000;
// URL-friendly tab names; the database is always matched by status NAME so ids can differ.
const TABS = { pending: "Pending", approved: "Approved", "needs-update": "Needs update" };
const DECISIONS = { approve: "Approved", "request-changes": "Needs update" };

function createReviews({ db }) {
  const base = () => db("field_entry as e")
    .join("program as p", "p.program_id", "e.program_id")
    .join("pillar as pl", "pl.pillar_id", "p.pillar_id")
    .join("entry_type as t", "t.entry_type_id", "e.entry_type_id")
    .join("review_status as s", "s.review_status_id", "e.review_status_id")
    .join("staff_user as u", "u.user_id", "e.recorded_by_user_id");
  // to_char: a plain date must not shift by a day because of the server's time zone.
  const entryDate = () => db.raw("to_char(e.entry_date, 'YYYY-MM-DD') as entry_date");

  async function paginate(q, page, orderBy) {
    const [{ n }] = await q.clone().count({ n: "*" });
    const pages = Math.max(1, Math.ceil(Number(n) / PAGE_SIZE));
    const p = Math.min(Math.max(1, page), pages);
    const rows = await q
      .select("e.entry_id", "e.synced_at", "p.program_name", "pl.pillar_name", "t.type_name", "s.status_name", "u.first_name", "u.last_name", entryDate(),
        db.raw("(select count(*)::int from photo ph where ph.entry_id = e.entry_id and ph.withdrawn_at is null) as photos"))
      .orderBy(orderBy).limit(PAGE_SIZE).offset((p - 1) * PAGE_SIZE);
    return { rows, page: p, pages, total: Number(n) };
  }

  // Pending: oldest first, so nobody's work waits behind newer entries. Reviewed: newest first.
  function listQueue(tab, page) {
    const dir = tab === "pending" ? "asc" : "desc";
    return paginate(base().where("s.status_name", TABS[tab]), page, [{ column: "e.synced_at", order: dir }, { column: "e.entry_id", order: dir }]);
  }

  async function tabCounts() {
    const rows = await db("field_entry as e").join("review_status as s", "s.review_status_id", "e.review_status_id")
      .groupBy("s.status_name").select("s.status_name", db.raw("count(*)::int as n"));
    const byName = new Map(rows.map((r) => [r.status_name, r.n]));
    return Object.fromEntries(Object.entries(TABS).map(([tab, name]) => [tab, byName.get(name) || 0]));
  }

  function listEntries({ status, pillar, program, from, to, page }) {
    const q = base();
    if (TABS[status]) q.where("s.status_name", TABS[status]);
    if (pillar) q.where("p.pillar_id", pillar);
    if (program) q.where("e.program_id", program);
    if (from) q.where("e.entry_date", ">=", from);
    if (to) q.where("e.entry_date", "<=", to);
    return paginate(q, page, [{ column: "e.entry_date", order: "desc" }, { column: "e.entry_id", order: "desc" }]);
  }

  const listPrograms = () => db("program").select("program_id", "program_name").orderBy("program_name");
  const listPillars = () => db("pillar").select("pillar_id", "pillar_name").orderBy("pillar_id");

  async function getEntry(id) {
    const entry = await base().leftJoin("staff_user as r", "r.user_id", "e.reviewed_by_user_id").where("e.entry_id", id)
      .first("e.entry_id", "e.program_id", "e.version_no", "e.location_source", "e.gps_error", "e.latitude", "e.longitude", "e.gps_accuracy_m",
        "e.place_name", "e.note", "e.review_note", "e.reviewed_at", "e.synced_at", "p.program_name", "p.location_name", "pl.pillar_name",
        "t.type_name", "s.status_name", "u.first_name", "u.last_name", "r.first_name as reviewer_first", "r.last_name as reviewer_last", entryDate());
    if (!entry) return null;
    const [metrics, photos] = await Promise.all([
      db("entry_metric as m").join("metric_type as t", "t.metric_type_id", "m.metric_type_id").where("m.entry_id", id)
        .orderBy("t.metric_type_id").select("t.metric_type_id", "t.metric_name", "t.unit", "m.metric_value"),
      db("photo").where({ entry_id: id }).whereNull("withdrawn_at").orderBy("photo_id")
        .select("photo_id", "alt_text", "upload_status", "shows_people", "shows_minor"),
    ]);
    const consents = photos.length ? await db("photo_consent as pc").join("consent as c", "c.consent_id", "pc.consent_id")
      .whereIn("pc.photo_id", photos.map((p) => p.photo_id)).orderBy("c.consent_id")
      .select("pc.photo_id", "c.person_first", "c.person_last", "c.consent_method", "c.is_minor", "c.guardian_first", "c.guardian_last", "c.withdrawn_at") : [];
    for (const p of photos) {
      p.consents = consents.filter((c) => c.photo_id === p.photo_id);
      // Same rule as the photo_publishable view, minus the approval it is waiting for. This only warns
      // the reviewer; the view is what actually keeps a photo off public pages.
      p.consentMissing = p.shows_people && (!p.consents.length || p.consents.some((c) => c.withdrawn_at) || (p.shows_minor && !p.consents.some((c) => c.is_minor)));
    }
    return { ...entry, metrics, photos };
  }

  const getPhoto = (entryId, photoId) => db("photo")
    .where({ entry_id: entryId, photo_id: photoId, upload_status: "uploaded" }).whereNull("withdrawn_at").first("file_path");

  // Locks the entry WITHOUT a join, then reads its status. With a join, PostgreSQL re-checks the join
  // after waiting for another reviewer and returns no row, so a reviewed entry would look deleted.
  async function lockEntry(trx, id) {
    const entry = await trx("field_entry").where({ entry_id: id }).forUpdate()
      .first("version_no", "program_id", "note", "review_status_id", trx.raw("to_char(entry_date, 'YYYY-MM-DD') as entry_date"));
    if (!entry) return null;
    const status = await trx("review_status").where({ review_status_id: entry.review_status_id }).first("status_name");
    return { ...entry, status_name: status.status_name };
  }

  // Returns "saved", "missing", "reviewed", "changed" or "uploading". `version` is the version the
  // reviewer was looking at: if the entry changed since, they must look again before deciding.
  async function decide(actorId, id, decision, { version, note }) {
    return db.transaction(async (trx) => {
      const entry = await lockEntry(trx, id);
      if (!entry) return "missing";
      if (entry.status_name !== "Pending") return "reviewed";
      if (entry.version_no !== version) return "changed";
      // A photo that arrives AFTER approval would go public without anyone having looked at it.
      if (decision === "approve" && await trx("photo").where({ entry_id: id }).whereNull("withdrawn_at").whereNot("upload_status", "uploaded").first("photo_id")) return "uploading";
      const next = await trx("review_status").where({ status_name: DECISIONS[decision] }).first("review_status_id");
      await trx("field_entry").where({ entry_id: id }).update({
        review_status_id: next.review_status_id, reviewed_by_user_id: actorId, reviewed_at: trx.fn.now(), review_note: note || null,
      });
      await audit(trx, { userId: actorId, action: "update", tableName: "field_entry", recordId: id, details: { event: "entry_reviewed", from: "Pending", to: DECISIONS[decision] } });
      return "saved";
    });
  }

  // Checks an admin's correction. Returns { errors, values }; the rules match the phone's.
  async function validateEdit(entry, body, nowMs) {
    const errors = [];
    const text = (v) => (typeof v === "string" ? v.trim() : "");
    const programId = /^\d{1,9}$/.test(text(body.program_id)) ? Number(body.program_id) : 0;
    if (!await db("program").where({ program_id: programId }).first("program_id")) errors.push("Choose a program.");
    const date = text(body.entry_date);
    if (!validDate(date) || date < "2020-01-01" || date > latestAllowedDate(nowMs)) errors.push("Enter a real date that is not in the future.");
    const note = text(body.note).replace(/\r\n?/g, "\n");
    if (note.length > NOTE_MAX) errors.push(`The note is too long (${NOTE_MAX} letters at most).`);
    const metrics = [];
    for (const t of await editableMetrics(entry)) {
      const raw = text(body[`metric_${t.metric_type_id}`]);
      if (raw === "") continue;
      if (!/^\d{1,10}(\.\d{1,2})?$/.test(raw) || Number(raw) > MAX_METRIC) errors.push(`${t.metric_name.replace(/_/g, " ")}: enter a number, 0 or more.`);
      else metrics.push({ metric_type_id: t.metric_type_id, metric_value: Number(raw) });
    }
    if ((ENTRY_TYPE_METRICS[entry.type_name] || []).length && !metrics.length && !errors.length) errors.push("Add at least one number for this kind of entry.");
    return { errors, values: { program_id: programId, entry_date: date, note: note || null, metrics } };
  }

  // The numbers this kind of entry has (an entry type without a rule keeps whatever it already has).
  async function editableMetrics(entry) {
    const all = await db("metric_type").orderBy("metric_type_id").select("metric_type_id", "metric_name", "unit");
    const names = ENTRY_TYPE_METRICS[entry.type_name] || entry.metrics.map((m) => m.metric_name);
    return all.filter((t) => names.includes(t.metric_name));
  }

  // Keeps the old values in entry_version and sends the entry back to Pending, so a changed number can
  // never reach the public site on the strength of an earlier approval.
  async function saveEdit(actorId, id, version, values) {
    return db.transaction(async (trx) => {
      const old = await lockEntry(trx, id);
      if (!old) return "missing";
      if (old.version_no !== version) return "changed";
      const oldMetrics = await trx("entry_metric").where({ entry_id: id }).orderBy("metric_type_id").select("metric_type_id", "metric_value");
      const { max } = await trx("entry_version").where({ entry_id: id }).max({ max: "version_num" }).first();
      await trx("entry_version").insert({
        entry_id: id, version_num: Math.max((max || 0) + 1, old.version_no), edited_by_user_id: actorId,
        data_snapshot: JSON.stringify({ program_id: old.program_id, entry_date: old.entry_date, note: old.note, review_status: old.status_name, metrics: oldMetrics }),
      });
      const pending = await trx("review_status").where({ status_name: "Pending" }).first("review_status_id");
      await trx("field_entry").where({ entry_id: id }).update({
        program_id: values.program_id, entry_date: values.entry_date, note: values.note, version_no: old.version_no + 1,
        review_status_id: pending.review_status_id, reviewed_by_user_id: null, reviewed_at: null, review_note: null,
      });
      await trx("entry_metric").where({ entry_id: id }).del();
      if (values.metrics.length) await trx("entry_metric").insert(values.metrics.map((m) => ({ entry_id: id, ...m })));
      await audit(trx, { userId: actorId, action: "update", tableName: "field_entry", recordId: id, details: { event: "entry_edited", from_version: old.version_no, from: old.status_name, to: "Pending" } });
      return "saved";
    });
  }

  async function deleteEntry(actorId, id, version, status) {
    return db.transaction(async (trx) => {
      const entry = await trx("field_entry").where({ entry_id: id }).first("client_uuid");
      if (!entry) return "missing";
      // Serialize deletion with a phone replaying its original submission.
      await trx.raw("select pg_advisory_xact_lock(hashtext(?))", [entry.client_uuid]);
      const old = await lockEntry(trx, id);
      if (!old) return "missing";
      if (old.version_no !== version || old.status_name !== status) return "changed";
      const linked = { entry_id: id };
      await trx("photo").where(linked).update({
        entry_id: null, withdrawn_at: trx.raw("coalesce(withdrawn_at, now())"),
      });
      // Detaching a story bypasses its source-report approval check on the public site.
      await trx("story").where(linked).where({ status: "published" }).update({ status: "draft" });
      await trx("story").where(linked).update({ entry_id: null });
      await trx("donor_update_source").where(linked).del();
      await trx("entry_version").where(linked).del();
      await trx("field_entry").where(linked).del(); // entry_metric cascades
      await audit(trx, { userId: actorId, action: "delete", tableName: "field_entry", recordId: id,
        details: { client_uuid: entry.client_uuid, from: old.status_name } });
      return "deleted";
    });
  }

  return { listQueue, tabCounts, listEntries, listPrograms, listPillars, getEntry, getPhoto, decide, validateEdit, editableMetrics, saveEdit, deleteEntry };
}

module.exports = { createReviews, TABS, DECISIONS, NOTE_MAX };
