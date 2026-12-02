// Database work for the field app. The important idea: an entry, its metrics, its photo records and
// all consent records are written in ONE transaction, keyed by the phone-made client_uuid. So:
//   - a retry (the phone never got our answer) finds the same entry and creates nothing new
//   - a failure half way rolls everything back, so there are never entries without their consents
// Consent rows have no client id of their own (an open database item), so the entry's idempotency
// is what protects them from being duplicated.
"use strict";

const { photoKey } = require("./photoStorage");
const { ENTRY_TYPE_METRICS } = require("../validation/fieldEntry");

class ApiError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

// Everything the phone needs to build the form offline, plus id sets for validation.
async function getFieldLookups(db) {
  const [programs, pillars, entryTypes, metricTypes] = await Promise.all([
    db("program as p").join("province as pr", "pr.province_id", "p.province_id")
      .join("pillar as pil", "pil.pillar_id", "p.pillar_id")
      .where((q) => q.whereNull("p.program_status").orWhereNot("p.program_status", "completed"))
      .orderBy("p.program_name")
      .select("p.program_id", "p.program_name", "p.program_type", "p.pillar_id", "pil.pillar_name", "p.location_name", "p.latitude", "p.longitude", "pr.province_name"),
    db("pillar").orderBy("pillar_id").select("pillar_id", "pillar_name"),
    db("entry_type").orderBy("entry_type_id").select("entry_type_id", "type_name"),
    db("metric_type").orderBy("metric_type_id").select("metric_type_id", "metric_name", "unit"),
  ]);
  return { programs, pillars, entryTypes, metricTypes };
}

// Same data as sets/maps for the validator. Completed programs are still accepted (a late entry
// about a finished project is valid), so we look at all program ids.
async function getValidationLookups(db) {
  const [{ entryTypes, metricTypes }, programRows] = await Promise.all([getFieldLookups(db), db("program").select("program_id")]);
  return {
    programIds: new Set(programRows.map((r) => r.program_id)),
    entryTypes: new Map(entryTypes.map((t) => [t.entry_type_id, { name: t.type_name }])),
    metricTypes: new Map(metricTypes.map((m) => [m.metric_type_id, { name: m.metric_name }])),
  };
}

function lookupsForPhone(l) {
  const metricByName = new Map(l.metricTypes.map((m) => [m.metric_name, m.metric_type_id]));
  return {
    pillars: l.pillars || [],
    programs: l.programs.map((p) => ({
      program_id: p.program_id, name: p.program_name, type: p.program_type,
      pillar_id: p.pillar_id, pillar_name: p.pillar_name,
      location_name: p.location_name, province: p.province_name,
      latitude: Number(p.latitude), longitude: Number(p.longitude),
    })),
    // metric_type_ids: which numbers to ask for. null = no rule, show all.
    entry_types: l.entryTypes.map((t) => ({
      entry_type_id: t.entry_type_id, name: t.type_name,
      metric_type_ids: ENTRY_TYPE_METRICS[t.type_name] ? ENTRY_TYPE_METRICS[t.type_name].map((n) => metricByName.get(n)).filter(Boolean) : null,
    })),
    metric_types: l.metricTypes.map((m) => ({ metric_type_id: m.metric_type_id, name: m.metric_name, unit: m.unit })),
  };
}

async function photosOfEntry(q, entryId) {
  return q("photo").where({ entry_id: entryId }).orderBy("photo_id").select("photo_uuid", "upload_status");
}

// Saves a validated entry. Returns { created, entry_id, review_status, version_no, photos }.
async function saveFieldEntry(db, user, v, now = new Date()) {
  return db.transaction(async (trx) => {
    // The review status is looked up BY NAME so ids can differ between databases.
    const pending = await trx("review_status").where({ status_name: "Pending" }).first("review_status_id", "status_name");
    if (!pending) throw new Error("review_status 'Pending' is missing from the database");

    const inserted = await trx("field_entry")
      .insert({
        client_uuid: v.client_uuid, program_id: v.program_id, entry_type_id: v.entry_type_id, entry_date: v.entry_date,
        ...v.location, note: v.note,
        recorded_by_user_id: user.user_id, // from the session, never from the phone's JSON
        review_status_id: pending.review_status_id, device_created_at: v.device_created_at, synced_at: now,
      })
      .onConflict("client_uuid").ignore()
      .returning(["entry_id", "version_no"]);

    if (!inserted.length) {
      // Retry of an entry we already have: change nothing, report what exists. An id that belongs
      // to another worker is refused (and nothing about it is revealed).
      const existing = await trx("field_entry as e").join("review_status as r", "r.review_status_id", "e.review_status_id")
        .where("e.client_uuid", v.client_uuid).first("e.entry_id", "e.version_no", "e.recorded_by_user_id", "r.status_name");
      if (existing.recorded_by_user_id !== user.user_id) throw new ApiError(409, "client_uuid_in_use", "That entry id belongs to someone else.");
      // F-06: the phone says it edited version N, but the office has since changed the entry
      // (version_no moved on). Never overwrite and never drop the phone's copy: keep it as a
      // conflict version for staff to compare and choose. Resending the same copy adds nothing.
      let conflict = false;
      if (v.base_version !== undefined && v.base_version !== existing.version_no) {
        conflict = true;
        const snapshot = JSON.stringify(v);
        const already = await trx("entry_version").where({ entry_id: existing.entry_id, is_conflict: true }).whereRaw("data_snapshot = ?::jsonb", [snapshot]).first("version_id");
        if (!already) {
          const { max } = await trx("entry_version").where({ entry_id: existing.entry_id }).max({ max: "version_num" }).first();
          await trx("entry_version").insert({
            entry_id: existing.entry_id, version_num: Math.max(max || 0, existing.version_no) + 1, edited_by_user_id: user.user_id,
            is_conflict: true, data_snapshot: snapshot,
          });
        }
      }
      return { created: false, conflict, entry_id: existing.entry_id, review_status: existing.status_name, version_no: existing.version_no, photos: await photosOfEntry(trx, existing.entry_id) };
    }

    const entryId = inserted[0].entry_id;
    if (v.metrics.length) await trx("entry_metric").insert(v.metrics.map((m) => ({ entry_id: entryId, ...m })));

    for (const p of v.photos) {
      const rows = await trx("photo")
        .insert({
          file_path: photoKey(p.photo_uuid, p.mime, now), entry_id: entryId, photo_uuid: p.photo_uuid, bytes: p.bytes,
          width_px: p.width_px, height_px: p.height_px, alt_text: p.alt_text, shows_people: p.shows_people,
          shows_minor: p.shows_minor, upload_status: "queued", taken_at: p.taken_at,
        })
        .onConflict("photo_uuid").ignore().returning("photo_id");
      // A photo id already used by another entry means a buggy or hostile client: refuse the lot.
      if (!rows.length) throw new ApiError(409, "photo_uuid_in_use", "That photo id is already used.");
      for (const person of p.people) {
        const { consented_at: consentedAt, ...fields } = person;
        const [c] = await trx("consent")
          .insert({ ...fields, consent_method: p.consent_method, recorded_by_user_id: user.user_id, ...(consentedAt ? { consented_at: consentedAt } : {}) })
          .returning("consent_id");
        await trx("photo_consent").insert({ photo_id: rows[0].photo_id, consent_id: c.consent_id });
      }
    }

    return { created: true, entry_id: entryId, review_status: pending.status_name, version_no: inserted[0].version_no, photos: await photosOfEntry(trx, entryId) };
  });
}

// The photo row, but only if it belongs to an entry recorded by this user (no looking at others').
function findOwnPhoto(db, photoUuid, userId) {
  return db("photo as p").join("field_entry as e", "e.entry_id", "p.entry_id")
    .where({ "p.photo_uuid": photoUuid, "e.recorded_by_user_id": userId })
    .first("p.photo_id", "p.file_path", "p.upload_status");
}

function markPhotoUploaded(db, photoId, bytes) {
  return db("photo").where({ photo_id: photoId }).update({ upload_status: "uploaded", bytes });
}

async function listMyEntries(db, userId, limit = 100) {
  const rows = await db("field_entry as e")
    .join("program as p", "p.program_id", "e.program_id")
    .join("entry_type as t", "t.entry_type_id", "e.entry_type_id")
    .join("review_status as r", "r.review_status_id", "e.review_status_id")
    .where("e.recorded_by_user_id", userId)
    .orderBy("e.entry_id", "desc").limit(limit)
    .select("e.entry_id", "e.client_uuid", db.raw("to_char(e.entry_date, 'YYYY-MM-DD') as entry_date"), "e.synced_at", "e.version_no", "e.review_note", "e.reviewed_at",
      "p.program_name", "t.type_name", "r.status_name as review_status");
  if (!rows.length) return [];
  const counts = await db("photo").whereIn("entry_id", rows.map((r) => r.entry_id)).groupBy("entry_id")
    .select("entry_id", db.raw("count(*)::int as photos"), db.raw("count(*) filter (where upload_status = 'uploaded')::int as photos_uploaded"));
  const byEntry = new Map(counts.map((c) => [c.entry_id, c]));
  return rows.map((r) => ({
    client_uuid: r.client_uuid, entry_date: r.entry_date,
    program_name: r.program_name, entry_type: r.type_name, review_status: r.review_status,
    review_note: r.review_note, synced_at: r.synced_at, reviewed_at: r.reviewed_at,
    photos: byEntry.get(r.entry_id)?.photos || 0, photos_uploaded: byEntry.get(r.entry_id)?.photos_uploaded || 0,
  }));
}

module.exports = { ApiError, getFieldLookups, getValidationLookups, lookupsForPhone, saveFieldEntry, findOwnPhoto, markPhotoUploaded, listMyEntries };
