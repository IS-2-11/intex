// Drafts, "Publish live", version history and "Unpublish" for stories and programs (business
// profiles are programs). Same idea as pages in content.js (decision D-065):
//   - the live record (story / program row) is what the public site reads, and only
//     "Publish live" ever changes it;
//   - every save is a content_version row (status 'draft') whose body_snapshot holds ALL the
//     editable fields of the record, exactly as the editor form defines them;
//   - a brand-new record is created hidden (story status 'draft', program is_published = false)
//     together with version 1, so nothing is public until someone with publish permission says so.
// The "Published" checkbox and the status select are removed from these forms: this flow is the
// only way to make them public, so there is never a second, unversioned way to publish.
"use strict";

const { audit } = require("./audit");
const { latestDeletion, withoutDeletedBusinessPages, deletionPublishError } = require("./businessPageDeletion");
const {
  TABLES, ValidationError, coerceBody, fillProgramCoords, validateTableRules,
  parseConsentIds, validateConsentLinks, saveConsentLinks, friendlyPgError,
  parsePhotoIds, validatePhotoLinks, savePhotoLinks,
} = require("./dataEditor");

// content_version has one id column per kind of record (CHECK: exactly one is set).
const KEY = { story: "story_id", program: "program_id" };

const STATUS = {
  live: "Live",
  draft: "Draft waiting to be published",
  notPublished: "Not published yet",
};

const parseSnap = (s) => (typeof s === "string" ? JSON.parse(s) : s);
const isVersioned = (table) => Object.prototype.hasOwnProperty.call(KEY, table);

// The form fields minus the one that used to be a second publish switch.
function editableFields(table) {
  const def = TABLES[table];
  return def.fields.filter((f) => f.name !== def.publishField.name);
}

// The table definition as the edit screen should show it (no Published / Status control).
function editableDef(table) {
  return { ...TABLES[table], fields: editableFields(table) };
}

const isLiveRecord = (table, rec) => (table === "story" ? rec.status === "published" : rec.is_published === true);

// A DATE column comes back as a JS Date at local midnight; format it back to YYYY-MM-DD.
function dateText(d) {
  if (!(d instanceof Date)) return d ?? null;
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function createRecordVersions({ db }) {
  // The Site editor may manage business programs only. Apply that scope when the row is locked
  // as well as when it is displayed, so a concurrent Records & lists change can't expose a project.
  function matchingRecord(q, table, id, businessOnly) {
    const query = q(table).where({ [KEY[table]]: id });
    return businessOnly ? withoutDeletedBusinessPages(q, query.where({ program_type: "business" })) : query;
  }

  // Validates the form exactly like the old direct save did, and returns the snapshot to store.
  // Stories also keep their chosen consent records in the snapshot (they are part of the form).
  async function snapshotFromBody(table, body) {
    const data = coerceBody(editableDef(table), body);
    if (table === "program") await fillProgramCoords(db, data);
    validateTableRules(table, data);
    if (table === "story") {
      // Photos picked from field reports bring their people's consent records with them (12-04), so a
      // story can't be published with a photo of someone whose consent isn't linked.
      const photoIds = parsePhotoIds(body);
      const photoConsents = await validatePhotoLinks(db, photoIds);
      const consentIds = [...new Set([...parseConsentIds(body), ...photoConsents.map(Number)])];
      // Drafts only need the consents to exist; the "active consent" rule is checked at publish time.
      await validateConsentLinks(db, { status: "draft" }, consentIds);
      data.consent_ids = consentIds;
      data.photo_ids = photoIds;
    }
    return data;
  }

  async function snapshotOfRecord(table, rec) {
    const snap = {};
    for (const f of editableFields(table)) snap[f.name] = f.type === "date" ? dateText(rec[f.name]) : (rec[f.name] ?? null);
    if (table === "story") {
      snap.consent_ids = await db("story_consent").where({ story_id: rec.story_id }).orderBy("consent_id").pluck("consent_id");
      snap.photo_ids = await db("story_photo").where({ story_id: rec.story_id }).orderBy("photo_id").pluck("photo_id");
    }
    return snap;
  }

  // True when two snapshots hold the same field values (JSONB does not keep key order, so compare by field).
  function sameSnapshot(table, a, b) {
    const same = (x, y) => String(x ?? "") === String(y ?? "");
    for (const f of editableFields(table)) {
      if (f.type === "number" && a[f.name] != null && b[f.name] != null) {
        if (Number(a[f.name]) !== Number(b[f.name])) return false;
      } else if (!same(a[f.name], b[f.name])) return false;
    }
    if (table === "story") {
      const sort = (x) => [...(x || [])].map(Number).sort((m, n) => m - n).join(",");
      if (sort(a.consent_ids) !== sort(b.consent_ids)) return false;
      if (sort(a.photo_ids) !== sort(b.photo_ids)) return false;
    }
    return true;
  }

  async function nextVersionNum(trx, table, id) {
    const { max } = await trx("content_version").where({ [KEY[table]]: id }).max({ max: "version_num" }).first();
    return (max || 0) + 1;
  }

  async function insertDraft(trx, actorId, table, id, snap) {
    const versionNum = await nextVersionNum(trx, table, id);
    const [ver] = await trx("content_version").insert({
      [KEY[table]]: id,
      version_num: versionNum,
      status: "draft",
      saved_by_user_id: actorId,
      saved_at: new Date(),
      body_snapshot: JSON.stringify(snap),
    }).returning(["version_id", "version_num"]);
    return ver;
  }

  async function guard(fn) {
    try {
      return await fn();
    } catch (err) {
      const msg = friendlyPgError(err);
      if (msg) throw new ValidationError(msg);
      throw err;
    }
  }

  // New record: hidden (not public) + version 1.
  async function createDraftRecord(actorId, table, body) {
    const snap = await snapshotFromBody(table, body);
    const { consent_ids: consentIds, photo_ids: photoIds, ...fields } = snap;
    const hidden = table === "story" ? { status: "draft" } : { is_published: false };
    return guard(() => db.transaction(async (trx) => {
      const [row] = await trx(table).insert({ ...fields, ...hidden }).returning(TABLES[table].pk);
      const id = row[TABLES[table].pk];
      const ver = await insertDraft(trx, actorId, table, id, snap);
      await audit(trx, { userId: actorId, action: "create", tableName: table, recordId: id, details: { event: `${table}_draft_created`, version_num: ver.version_num, version_id: ver.version_id } });
      return { ok: true, id, versionNum: ver.version_num };
    }));
  }

  async function saveDraft(actorId, table, id, body, { businessOnly = false } = {}) {
    const snap = await snapshotFromBody(table, body);
    return guard(() => db.transaction(async (trx) => {
      const rec = await matchingRecord(trx, table, id, businessOnly).forUpdate().first();
      if (!rec) return { ok: false, notFound: true };
      // Draft only: the live record is deliberately not touched.
      const ver = await insertDraft(trx, actorId, table, id, snap);
      await audit(trx, { userId: actorId, action: "update", tableName: table, recordId: id, details: { event: `${table}_draft_saved`, version_num: ver.version_num, version_id: ver.version_id } });
      return { ok: true, id, versionNum: ver.version_num };
    }));
  }

  // Publish the form's text (body) or one saved version (versionId).
  async function publish(actorId, table, id, { body, versionId, businessOnly = false } = {}) {
    const formSnap = versionId ? null : await snapshotFromBody(table, body || {});
    return guard(() => db.transaction(async (trx) => {
      const rec = await matchingRecord(trx, table, id, businessOnly).forUpdate().first();
      if (!rec) return { ok: false, notFound: true };
      if (table === "program" && rec.program_type === "business") {
        const error = deletionPublishError(await latestDeletion(trx, id));
        if (error) throw new ValidationError(error);
      }
      let ver;
      if (versionId) {
        ver = await trx("content_version").where({ version_id: versionId, [KEY[table]]: id }).first();
        if (!ver || (businessOnly && parseSnap(ver.body_snapshot).program_type !== "business")) return { ok: false, notFound: true };
      } else {
        // If the form is identical to the newest draft, publish that draft instead of making a duplicate.
        const newest = await trx("content_version").where({ [KEY[table]]: id }).orderBy("version_num", "desc").first();
        ver = newest && newest.status === "draft" && sameSnapshot(table, parseSnap(newest.body_snapshot), formSnap)
          ? newest
          : await insertDraft(trx, actorId, table, id, formSnap);
      }
      const snap = parseSnap((await trx("content_version").where({ version_id: ver.version_id }).first("body_snapshot")).body_snapshot);
      const { consent_ids: consentIds, photo_ids: photoIds, ...fields } = snap;
      const now = new Date();
      if (table === "story") {
        // 12-04: stories belong to a pillar, not a program. A version saved before then has program_id and
        // no pillar_id: keep the story's pillar (or its old program's pillar) so it never loses its page.
        delete fields.program_id;
        if (!fields.pillar_id) {
          fields.pillar_id = rec.pillar_id
            || (rec.program_id ? (await trx("program").where({ program_id: rec.program_id }).first("pillar_id"))?.pillar_id : null);
        }
        if (!fields.pillar_id) throw new ValidationError("Choose the pillar this story shows under, then publish.");
        // Photos are checked again (a report or consent may have changed since the draft was saved).
        const photoConsents = await validatePhotoLinks(trx, photoIds || []);
        const allConsents = [...new Set([...(consentIds || []).map(Number), ...photoConsents.map(Number)])];
        // Same rule as before: the public story pages hide a story without an active consent.
        await validateConsentLinks(trx, { status: "published" }, allConsents);
        await trx("story").where({ story_id: id }).update({ ...fields, program_id: null, status: "published", published_by_user_id: actorId, published_at: now, withdrawn_at: null });
        await saveConsentLinks(trx, id, allConsents);
        await savePhotoLinks(trx, id, photoIds || []);
      } else {
        await trx("program").where({ program_id: id }).update({ ...fields, is_published: true });
      }
      await trx("content_version").where({ version_id: ver.version_id }).update({ status: "published", published_by_user_id: actorId, published_at: now });
      await audit(trx, { userId: actorId, action: "publish", tableName: table, recordId: id, details: { event: `${table}_published`, version_num: ver.version_num, version_id: ver.version_id } });
      return { ok: true, id, versionNum: ver.version_num };
    }));
  }

  // Restore = copy an old version into a NEW draft; the live record is not changed.
  async function restore(actorId, table, id, versionId, { businessOnly = false } = {}) {
    return db.transaction(async (trx) => {
      const rec = await matchingRecord(trx, table, id, businessOnly).forUpdate().first();
      if (!rec) return { ok: false, notFound: true };
      const ver = await trx("content_version").where({ version_id: versionId, [KEY[table]]: id }).first();
      if (!ver || (businessOnly && parseSnap(ver.body_snapshot).program_type !== "business")) return { ok: false, notFound: true };
      const created = await insertDraft(trx, actorId, table, id, parseSnap(ver.body_snapshot));
      await audit(trx, { userId: actorId, action: "update", tableName: table, recordId: id, details: { event: `${table}_version_restored`, restored_from_version: ver.version_num, new_version_num: created.version_num } });
      return { ok: true, restoredFrom: ver.version_num, versionNum: created.version_num };
    });
  }

  // Take it off the public site (the record and its history stay).
  async function unpublish(actorId, table, id, { businessOnly = false } = {}) {
    return db.transaction(async (trx) => {
      const rec = await matchingRecord(trx, table, id, businessOnly).forUpdate().first();
      if (!rec) return { ok: false, notFound: true };
      if (table === "program" && rec.program_type === "business") {
        return { ok: false, error: "Request business page deletion in Site editor → Business pages." };
      }
      if (!isLiveRecord(table, rec)) return { ok: false, error: "This is not live, so there is nothing to unpublish." };
      if (table === "story") await trx("story").where({ story_id: id }).update({ status: "withdrawn", withdrawn_at: new Date() });
      else await trx("program").where({ program_id: id }).update({ is_published: false });
      await audit(trx, { userId: actorId, action: "withdraw", tableName: table, recordId: id, details: { event: `${table}_unpublished` } });
      return { ok: true, id };
    });
  }

  // "Live" / "Draft waiting to be published" / "Not published yet" for each row of the list.
  async function statusById(table, rows) {
    const pk = TABLES[table].pk;
    const ids = rows.map((r) => r[pk]);
    const versions = ids.length
      ? await db("content_version").whereIn(KEY[table], ids).orderBy("version_num", "asc").select(KEY[table], "status")
      : [];
    const newest = new Map(versions.map((v) => [v[KEY[table]], v.status])); // later rows overwrite earlier ones
    const out = {};
    for (const r of rows) {
      out[r[pk]] = isLiveRecord(table, r) ? (newest.get(r[pk]) === "draft" ? STATUS.draft : STATUS.live) : STATUS.notPublished;
    }
    return out;
  }

  // Everything the edit screen needs; `view` is the result of dataEditor.loadTableView (labels for lookups).
  async function loadEditView(table, id, view, { businessOnly = false } = {}) {
    const rec = await matchingRecord(db, table, id, businessOnly).first();
    if (!rec) return null;
    const history = await db("content_version as cv")
      .join("staff_user as u", "u.user_id", "cv.saved_by_user_id")
      .where(`cv.${KEY[table]}`, id)
      .orderBy("cv.version_num", "desc")
      .select("cv.version_id", "cv.version_num", "cv.status", "cv.saved_at", "cv.body_snapshot", "u.first_name", "u.last_name");
    const versions = businessOnly ? history.filter((v) => parseSnap(v.body_snapshot).program_type === "business") : history;
    const liveSnap = await snapshotOfRecord(table, rec);
    const newest = versions[0];
    const draftSnap = newest && newest.status === "draft" ? parseSnap(newest.body_snapshot) : null;
    const isLive = isLiveRecord(table, rec);

    const show = (f, v) => {
      if (v === null || v === undefined || v === "") return "(blank)";
      if (f.type === "boolean") return v ? "Yes" : "No";
      if (f.type === "fk") return (view.fkLookups[f.name] || []).find((o) => Number(o[f.valueCol]) === Number(v))?.[f.labelCol] ?? `#${v}`;
      return String(v);
    };
    const compare = editableFields(table).map((f) => ({
      label: f.label,
      live: show(f, liveSnap[f.name]),
      draft: draftSnap ? show(f, draftSnap[f.name]) : null,
      changed: draftSnap ? show(f, liveSnap[f.name]) !== show(f, draftSnap[f.name]) : false,
    }));
    if (table === "story") {
      const names = (ids) => (ids || []).map((cid) => {
        const c = view.consentOptions.find((o) => o.consent_id === Number(cid));
        return c ? `${c.person_first} ${c.person_last}` : `#${cid}`;
      }).join(", ") || "(none)";
      const photoNames = (ids) => (ids || []).map((pid) => {
        const o = (view.photoOptions || []).find((x) => x.photo_id === Number(pid));
        return o ? `Report #${o.entry_id} photo` : `Photo #${pid}`;
      }).join(", ") || "(none)";
      const sortIds = (x) => [...(x || [])].map(Number).sort((m, n) => m - n).join(",");
      compare.push({
        label: "Photos from field reports",
        live: photoNames(liveSnap.photo_ids),
        draft: draftSnap ? photoNames(draftSnap.photo_ids) : null,
        changed: draftSnap ? sortIds(liveSnap.photo_ids) !== sortIds(draftSnap.photo_ids) : false,
      });
      compare.push({
        label: "Consent records",
        live: names(liveSnap.consent_ids),
        draft: draftSnap ? names(draftSnap.consent_ids) : null,
        changed: draftSnap ? !sameSnapshot("story", { ...liveSnap }, { ...liveSnap, consent_ids: draftSnap.consent_ids }) : false,
      });
    }
    return {
      record: rec,
      isLive,
      statusLine: isLive ? (draftSnap ? STATUS.draft : STATUS.live) : STATUS.notPublished,
      hasDraft: Boolean(draftSnap),
      compare,
      versions,
      // What the form starts with: the waiting draft, otherwise the live values.
      form: draftSnap || liveSnap,
    };
  }

  return { createDraftRecord, saveDraft, publish, restore, unpublish, statusById, loadEditView, editableDef };
}

module.exports = { createRecordVersions, isVersioned, STATUS };
