// One photo (with alt text) per Story and per Business (a program with program_type 'business').
//
// HOW IT IS STORED (no new column or table, so it deploys tonight without running SQL on RDS):
//   - The image itself is a WebP the browser already resized, saved through photoStorage as
//     site/<uuid>.webp, the same place and name pattern as Site editor photos. That means the existing
//     public route /site-images/<uuid>.webp serves it (it only ever serves site/<uuid>.webp files).
//   - The reference lives in ONE `page` row, slug "record-photos", status 'published'. page.body is JSON:
//       { "story:<id>": { file, alt, width, height, by, at }, "business:<id>": { ... } }
//     One small row means the public list pages get every photo with a single query.
//   - WHY not the site-<group> pages the Site editor uses: those go through draft -> approve, and
//     approving a site draft rewrites page.body from the draft, which would silently drop a photo written
//     straight to live. A separate row keeps the two features from overwriting each other.
//   - WHY it goes live at once (no draft): a photo is attached to a record that is itself only public
//     once published, so the route asks for publish permission instead (src/routes/recordPhotos.js).
//   - A replaced or removed photo's old file is kept in storage (like Site editor photos), so nothing
//     cached ever breaks and an accidental change can be undone from storage by an admin.
"use strict";

const { audit } = require("./audit");

const SLUG = "record-photos";
const KINDS = ["story", "business"];
const FILE_RE = /^site\/[0-9a-f-]{36}\.webp$/;
const MAX_ALT = 200;

const parse = (s) => {
  try {
    const v = JSON.parse(s || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
};

// Reads width and height from a WebP header (lossy "VP8 ", lossless "VP8L" or extended "VP8X").
// The server takes the size from the file itself, never from the browser, so <img width/height> is true.
// Returns null when the bytes are not a WebP we understand: the upload is then refused.
function webpSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 30) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP") return null;
  const chunk = buf.toString("ascii", 12, 16);
  if (chunk === "VP8X") return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
  if (chunk === "VP8 " && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === "VP8L" && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return null;
}

// Alt text: required, one line, short. Returns the cleaned text or null if missing.
function cleanAlt(value) {
  const alt = String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_ALT);
  return alt || null;
}

// Public URL for a stored file (served by createSiteImageRouter in src/routes/siteEditor.js).
const urlFor = (file) => `/site-images/${String(file).slice(5)}`;

function createRecordPhotos({ db }) {
  // Every photo, keyed "story:<id>" / "business:<id>". Only well-formed entries are returned, so a bad
  // value in the row can never put an arbitrary path into a public <img src>.
  async function all(q = db) {
    const row = await q("page").where({ slug: SLUG, status: "published" }).first("body");
    const out = {};
    for (const [key, v] of Object.entries(parse(row?.body))) {
      if (!/^(story|business):\d{1,9}$/.test(key) || !v || !FILE_RE.test(String(v.file))) continue;
      out[key] = { url: urlFor(v.file), alt: String(v.alt || ""), width: Number(v.width) || null, height: Number(v.height) || null };
    }
    return out;
  }

  async function get(kind, id) {
    return (await all())[`${kind}:${Number(id)}`] || null;
  }

  // Writes one change (value = new photo, or null to remove) under a row lock, so two staff saving
  // photos at the same moment never lose each other's change.
  async function write(actorId, kind, id, value) {
    if (!KINDS.includes(kind)) throw new Error("unknown kind");
    const key = `${kind}:${Number(id)}`;
    return db.transaction(async (trx) => {
      let page = await trx("page").where({ slug: SLUG }).forUpdate().first();
      if (!page) {
        const now = new Date();
        await trx("page").insert({
          slug: SLUG, title: "Story and business photos", body: "{}", status: "published",
          updated_by_user_id: actorId, published_by_user_id: actorId, published_at: now,
        }).onConflict("slug").ignore();
        page = await trx("page").where({ slug: SLUG }).forUpdate().first();
      }
      const map = parse(page.body);
      const had = Boolean(map[key]);
      if (value) map[key] = { ...value, by: actorId, at: new Date().toISOString() };
      else delete map[key];
      const now = new Date();
      await trx("page").where({ page_id: page.page_id }).update({
        body: JSON.stringify(map), status: "published", updated_by_user_id: actorId, updated_at: now,
        published_by_user_id: actorId, published_at: now,
      });
      await audit(trx, {
        userId: actorId, action: value ? "update" : "delete", tableName: "page", recordId: page.page_id,
        details: { event: value ? "record_photo_saved" : "record_photo_removed", record: key },
      });
      return { ok: true, changed: Boolean(value) || had };
    });
  }

  const save = (actorId, kind, id, { file, alt, width, height }) => write(actorId, kind, id, { file, alt, width, height });
  const remove = (actorId, kind, id) => write(actorId, kind, id, null);

  return { all, get, save, remove };
}

module.exports = { createRecordPhotos, webpSize, cleanAlt, urlFor, RECORD_PHOTOS_SLUG: SLUG, KINDS, MAX_ALT };
