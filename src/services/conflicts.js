// F-06 / A-01: sync conflicts. When a phone sends an edit based on an older version of a field entry
// than the office now has, src/services/fieldEntries.js keeps the phone's copy as an entry_version row
// with is_conflict = true and changes nothing. This file is the staff side of that rule:
//   - list the entries that still have a phone copy nobody has decided on
//   - put the office's current entry next to each phone copy, field by field
//   - resolve one copy: keep the office's version, or use the phone's version
// Using the phone's version works like an admin edit: the old values are saved in entry_version first,
// the entry goes back to "Pending", and both the entry and the version are written to audit_log.
// No schema change: it uses the existing is_conflict / is_chosen / resolved_by_user_id / resolved_at columns.
"use strict";

const { audit } = require("./audit");

const LOCATION_FIELDS = ["location_source", "gps_error", "latitude", "longitude", "gps_accuracy_m", "gps_captured_at"];
const CHOICES = ["office", "phone"];

function createConflicts({ db }) {
  // Unresolved phone copies: is_chosen stays NULL until someone decides.
  const open = (q = db) => q("entry_version").where({ is_conflict: true }).whereNull("is_chosen");

  async function countOpen() {
    const [{ n }] = await open().countDistinct({ n: "entry_id" });
    return Number(n);
  }

  async function openCountFor(entryId) {
    const [{ n }] = await open().where({ entry_id: entryId }).count({ n: "*" });
    return Number(n);
  }

  // Entries with at least one undecided phone copy, oldest conflict first.
  function listOpen() {
    return db("field_entry as e")
      .join("program as p", "p.program_id", "e.program_id")
      .join("entry_type as t", "t.entry_type_id", "e.entry_type_id")
      .join("review_status as s", "s.review_status_id", "e.review_status_id")
      .join("staff_user as u", "u.user_id", "e.recorded_by_user_id")
      .join(open().select("entry_id").count({ copies: "*" }).min({ first_at: "edited_at" }).groupBy("entry_id").as("c"), "c.entry_id", "e.entry_id")
      .orderBy([{ column: "c.first_at", order: "asc" }, { column: "e.entry_id", order: "asc" }])
      .select("e.entry_id", "p.program_name", "t.type_name", "s.status_name", "u.first_name", "u.last_name", "c.first_at",
        db.raw("c.copies::int as copies"), db.raw("to_char(e.entry_date, 'YYYY-MM-DD') as entry_date"));
  }

  // Names for the ids inside snapshots, so the page shows "Test Garden" and not "program 12".
  async function names() {
    const [programs, types, metrics] = await Promise.all([
      db("program").select("program_id", "program_name"),
      db("entry_type").select("entry_type_id", "type_name"),
      db("metric_type").orderBy("metric_type_id").select("metric_type_id", "metric_name", "unit"),
    ]);
    return {
      program: new Map(programs.map((r) => [r.program_id, r.program_name])),
      type: new Map(types.map((r) => [r.entry_type_id, r.type_name])),
      metrics,
    };
  }

  const placeText = (l, programPlace) => {
    if (!l || !l.location_source) return "Not sent";
    if (l.location_source === "gps") return `GPS ${Number(l.latitude)}, ${Number(l.longitude)} (within ${Number(l.gps_accuracy_m)} m)`;
    return `${programPlace || "Project's place"} (GPS: ${String(l.gps_error || "none").replace(/_/g, " ")})`;
  };
  const metricText = (m, value) => (value === undefined ? "Not recorded" : `${Number(value).toLocaleString("en")} ${m.unit || ""}`.trim());
  const label = (name) => { const s = name.replace(/_/g, " "); return s[0].toUpperCase() + s.slice(1); };

  // The office's entry next to each undecided phone copy. Returns null if the entry does not exist.
  async function compare(entryId) {
    const entry = await db("field_entry as e")
      .join("program as p", "p.program_id", "e.program_id")
      .join("entry_type as t", "t.entry_type_id", "e.entry_type_id")
      .join("review_status as s", "s.review_status_id", "e.review_status_id")
      .join("staff_user as u", "u.user_id", "e.recorded_by_user_id")
      .where("e.entry_id", entryId)
      .first("e.entry_id", "e.program_id", "e.entry_type_id", "e.version_no", "e.note", "e.synced_at", "p.program_name", "p.location_name",
        "t.type_name", "s.status_name", "u.first_name", "u.last_name", ...LOCATION_FIELDS.map((f) => `e.${f}`),
        db.raw("to_char(e.entry_date, 'YYYY-MM-DD') as entry_date"));
    if (!entry) return null;
    const [n, officeMetrics, photoUuids, copies, lastEdit] = await Promise.all([
      names(),
      db("entry_metric").where({ entry_id: entryId }).select("metric_type_id", "metric_value"),
      db("photo").where({ entry_id: entryId }).pluck("photo_uuid"),
      open().where({ "entry_version.entry_id": entryId }).join("staff_user as u", "u.user_id", "entry_version.edited_by_user_id")
        .orderBy("entry_version.version_id").select("entry_version.version_id", "entry_version.version_num", "entry_version.edited_at",
          "entry_version.data_snapshot", "u.first_name", "u.last_name"),
      // Who last changed the office copy (the edit the phone did not know about), if the audit trail has it.
      db("audit_log as a").leftJoin("staff_user as u", "u.user_id", "a.user_id")
        .where({ "a.table_name": "field_entry", "a.record_id": entryId, "a.action": "update" })
        .orderBy("a.audit_id", "desc").first("a.occurred_at", "u.first_name", "u.last_name"),
    ]);
    const officeByMetric = new Map(officeMetrics.map((m) => [m.metric_type_id, m.metric_value]));
    const known = new Set(photoUuids);

    const versions = copies.map((c) => {
      const s = c.data_snapshot || {};
      const phoneByMetric = new Map((s.metrics || []).map((m) => [m.metric_type_id, m.metric_value]));
      const usedMetrics = n.metrics.filter((m) => officeByMetric.has(m.metric_type_id) || phoneByMetric.has(m.metric_type_id));
      const rows = [
        { field: "Project or business", office: entry.program_name, phone: n.program.get(s.program_id) || "Unknown project" },
        { field: "Kind of entry", office: entry.type_name, phone: n.type.get(s.entry_type_id) || "Unknown kind" },
        { field: "Date", office: entry.entry_date, phone: s.entry_date || "Not sent" },
        ...usedMetrics.map((m) => ({ field: label(m.metric_name), office: metricText(m, officeByMetric.get(m.metric_type_id)), phone: metricText(m, phoneByMetric.get(m.metric_type_id)) })),
        { field: "Place", office: placeText(entry, entry.location_name), phone: placeText(s.location, entry.location_name) },
        { field: "Note", office: entry.note || "", phone: s.note || "", long: true },
      ].map((r) => ({ ...r, differs: r.office !== r.phone }));
      return {
        version_id: c.version_id, edited_at: c.edited_at, by: `${c.first_name} ${c.last_name}`,
        base_version: s.base_version, rows, differences: rows.filter((r) => r.differs).length,
        newPhotos: (s.photos || []).filter((p) => !known.has(p.photo_uuid)).length,
      };
    });
    return { entry, versions, lastEdit };
  }

  // Locks the entry row WITHOUT a join (same reason as lockEntry in reviews.js).
  async function lockEntry(trx, id) {
    const e = await trx("field_entry").where({ entry_id: id }).forUpdate()
      .first("entry_id", "version_no", "program_id", "entry_type_id", "note", "review_status_id", "review_note", ...LOCATION_FIELDS,
        trx.raw("to_char(entry_date, 'YYYY-MM-DD') as entry_date"));
    if (!e) return null;
    const s = await trx("review_status").where({ review_status_id: e.review_status_id }).first("status_name");
    return { ...e, status_name: s.status_name };
  }

  // Decides one phone copy. `version` is the entry version the staff member was looking at.
  // Returns "kept_office", "used_phone", "missing", "resolved" (someone already decided), "changed"
  // (the entry moved on since the page was opened), "invalid" (the phone copy cannot be applied) or
  // "no_choice".
  async function resolve(actorId, entryId, versionId, choice, version) {
    if (!CHOICES.includes(choice)) return "no_choice";
    return db.transaction(async (trx) => {
      const old = await lockEntry(trx, entryId);
      if (!old) return "missing";
      const copy = await trx("entry_version").where({ entry_id: entryId, version_id: versionId, is_conflict: true }).forUpdate()
        .first("version_id", "is_chosen", "data_snapshot");
      if (!copy) return "missing";
      if (copy.is_chosen !== null) return "resolved";
      if (old.version_no !== version) return "changed";

      const mark = (chosen) => trx("entry_version").where({ version_id: versionId })
        .update({ is_chosen: chosen, resolved_by_user_id: actorId, resolved_at: trx.fn.now() });

      if (choice === "office") {
        await mark(false);
        await audit(trx, { userId: actorId, action: "update", tableName: "entry_version", recordId: versionId, details: { event: "conflict_resolved", entry_id: entryId, kept: "office", entry_version: old.version_no } });
        return "kept_office";
      }

      const s = copy.data_snapshot || {};
      // The copy was checked when the phone sent it, but the lists may have changed since.
      const [program, type] = await Promise.all([
        trx("program").where({ program_id: s.program_id || 0 }).first("program_id"),
        trx("entry_type").where({ entry_type_id: s.entry_type_id || 0 }).first("entry_type_id"),
      ]);
      if (!program || !type || typeof s.entry_date !== "string" || !s.location || !s.location.location_source) return "invalid";
      const metrics = (Array.isArray(s.metrics) ? s.metrics : []).map((m) => ({ metric_type_id: m.metric_type_id, metric_value: m.metric_value }));

      // Keep the office's values first, exactly like an admin edit does, so this can be undone by hand.
      const oldMetrics = await trx("entry_metric").where({ entry_id: entryId }).orderBy("metric_type_id").select("metric_type_id", "metric_value");
      const { max } = await trx("entry_version").where({ entry_id: entryId }).max({ max: "version_num" }).first();
      await trx("entry_version").insert({
        entry_id: entryId, version_num: Math.max((max || 0) + 1, old.version_no), edited_by_user_id: actorId,
        data_snapshot: JSON.stringify({
          program_id: old.program_id, entry_type_id: old.entry_type_id, entry_date: old.entry_date, note: old.note,
          review_status: old.status_name, review_note: old.review_note, metrics: oldMetrics,
          location: Object.fromEntries(LOCATION_FIELDS.map((f) => [f, old[f]])), replaced_by_conflict_version: versionId,
        }),
      });
      const location = Object.fromEntries(LOCATION_FIELDS.map((f) => [f, s.location[f] ?? null]));
      const moved = Number(old.latitude) !== Number(location.latitude) || Number(old.longitude) !== Number(location.longitude);
      const pending = await trx("review_status").where({ status_name: "Pending" }).first("review_status_id");
      await trx("field_entry").where({ entry_id: entryId }).update({
        program_id: s.program_id, entry_type_id: s.entry_type_id, entry_date: s.entry_date, note: s.note || null, ...location,
        ...(moved ? { place_name: null } : {}), // the old place name described the old GPS point
        version_no: old.version_no + 1, review_status_id: pending.review_status_id, reviewed_by_user_id: null, reviewed_at: null, review_note: null,
      });
      await trx("entry_metric").where({ entry_id: entryId }).del();
      if (metrics.length) await trx("entry_metric").insert(metrics.map((m) => ({ entry_id: entryId, ...m })));
      await mark(true);
      await audit(trx, { userId: actorId, action: "update", tableName: "entry_version", recordId: versionId, details: { event: "conflict_resolved", entry_id: entryId, kept: "phone" } });
      await audit(trx, { userId: actorId, action: "update", tableName: "field_entry", recordId: entryId, details: { event: "conflict_resolved", from_version: old.version_no, from: old.status_name, to: "Pending", conflict_version_id: versionId } });
      return "used_phone";
    });
  }

  return { countOpen, openCountFor, listOpen, compare, resolve };
}

module.exports = { createConflicts, CHOICES };
