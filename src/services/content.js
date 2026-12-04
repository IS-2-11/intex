// A-02: website page editing with drafts, publishing, and version history (page + content_version).
//
// HOW IT WORKS (decision D-065, fixes BUG 1 in the Site Editing Review):
//   - `page` always holds the LIVE text. The public site only reads `page` rows with status
//     'published', so nothing that happens to a draft can change what visitors see.
//   - "Save draft" and "Restore to draft" only add a `content_version` row (status 'draft').
//   - "Publish live" copies one version's title/body into `page` and marks that version published.
//   - A page that was never published keeps showing the app's built-in default text.
"use strict";

const { audit } = require("./audit");

// `label` is the plain name staff see; the slug is only the code name used in the URL.
const DEFAULT_PAGES = [
  {
    slug: "home",
    label: "Home page: highlight card",
    title: "Recent community highlights",
    body: "Use this space to share a verified highlight on the public home page.",
  },
  {
    slug: "about",
    label: "About page: opening paragraph",
    title: "Partnering with Solomon Islands communities",
    body: "Solomon Rise & Care Association partners with local communities to expand opportunities, strengthen families, and build lasting self-reliance across the Solomon Islands.",
  },
];

// site-* rows belong to the on-page Site editor (src/services/siteText.js); this screen never touches them.
// "record-photos" is also reserved: it holds the story/business photo list (services/recordPhotos.js).
const SLUG_RE = /^(?!site-|record-photos$)[a-z0-9][a-z0-9-]{0,78}[a-z0-9]?$/;

// The three plain-language status lines staff see (kept in one place so list and edit screen agree).
const STATUS = {
  live: "Live",
  draft: "Draft waiting to be published",
  notPublished: "Not published yet",
  notSetUp: "Not set up yet (showing the default text)",
};

const parseSnap = (s) => (typeof s === "string" ? JSON.parse(s) : s);

function cleanFields({ title, body }) {
  const cleanTitle = String(title ?? "").trim();
  const cleanBody = String(body ?? "").replace(/\r\n?/g, "\n").trim();
  if (!cleanTitle || cleanTitle.length > 150) return { error: "Title is required (up to 150 characters)." };
  if (!cleanBody || cleanBody.length > 20000) return { error: "Body is required (up to 20,000 characters)." };
  return { title: cleanTitle, body: cleanBody };
}

function createContentService({ db }) {
  // Newest version number for a page, read inside the transaction while the page row is locked,
  // so two simultaneous saves can't both pick the same number.
  async function nextVersionNum(trx, pageId) {
    const { max } = await trx("content_version").where({ page_id: pageId }).max({ max: "version_num" }).first();
    return (max || 0) + 1;
  }

  // Makes sure a `page` row exists (content_version needs a page_id). A brand-new row is created as
  // status 'draft', which the public site ignores, so it keeps the built-in default text.
  async function lockOrCreatePage(trx, actorId, slug, seed) {
    let page = await trx("page").where({ slug }).forUpdate().first();
    if (!page) {
      const def = DEFAULT_PAGES.find((d) => d.slug === slug);
      [page] = await trx("page").insert({
        slug,
        title: def ? def.title : seed.title,
        body: def ? def.body : seed.body,
        status: "draft",
        updated_by_user_id: actorId,
      }).returning("*");
    }
    return page;
  }

  async function newestVersion(trx, pageId) {
    return trx("content_version").where({ page_id: pageId }).orderBy("version_num", "desc").first();
  }

  async function insertDraft(trx, actorId, page, fields, event, extra = {}) {
    const versionNum = await nextVersionNum(trx, page.page_id);
    const [ver] = await trx("content_version").insert({
      page_id: page.page_id,
      version_num: versionNum,
      status: "draft",
      saved_by_user_id: actorId,
      saved_at: new Date(),
      body_snapshot: JSON.stringify({ title: fields.title, body: fields.body }),
    }).returning(["version_id", "version_num"]);
    await audit(trx, {
      userId: actorId,
      action: "update",
      tableName: "page",
      recordId: page.page_id,
      details: { event, slug: page.slug, version_num: versionNum, version_id: ver.version_id, ...extra },
    });
    return ver;
  }

  async function listPages() {
    const rows = await db("page as p")
      .leftJoin("staff_user as u", "u.user_id", "p.updated_by_user_id")
      .orderBy("p.slug")
      .select("p.*", "u.first_name", "u.last_name");
    // Newest version per page tells us whether a draft is waiting (draft newer than the live text).
    const versions = await db("content_version").whereNotNull("page_id").orderBy("version_num", "asc").select("page_id", "status");
    const newestStatus = new Map(versions.map((v) => [v.page_id, v.status])); // later rows overwrite earlier ones
    const bySlug = new Map(rows.map((r) => [r.slug, r]));
    const withStatus = (r) => ({
      ...r,
      statusLine: r.status === "published" ? (newestStatus.get(r.page_id) === "draft" ? STATUS.draft : STATUS.live) : STATUS.notPublished,
    });
    const defaults = DEFAULT_PAGES.map((d) => (bySlug.has(d.slug)
      ? { ...withStatus(bySlug.get(d.slug)), label: d.label }
      : { slug: d.slug, title: d.title, body: d.body, label: d.label, statusLine: STATUS.notSetUp }));
    const extras = rows.filter((r) => !DEFAULT_PAGES.some((d) => d.slug === r.slug) && !r.slug.startsWith("site-") && r.slug !== "record-photos").map(withStatus); // record-photos: story/business photo list (services/recordPhotos.js), not a page
    return [...defaults, ...extras];
  }

  async function getPage(slug) {
    if (!SLUG_RE.test(slug)) return null;
    const row = await db("page").where({ slug }).first();
    const def = DEFAULT_PAGES.find((d) => d.slug === slug);
    if (!row && !def) return null;
    const versions = row
      ? await db("content_version as cv")
        .join("staff_user as u", "u.user_id", "cv.saved_by_user_id")
        .where("cv.page_id", row.page_id)
        .orderBy("cv.version_num", "desc")
        .select("cv.version_id", "cv.version_num", "cv.status", "cv.saved_at", "cv.published_at", "cv.body_snapshot", "u.first_name", "u.last_name")
      : [];
    const isLive = row?.status === "published";
    // "Live" is what visitors see: the published row, or the built-in default if never published.
    const live = isLive ? { title: row.title, body: row.body } : def ? { title: def.title, body: def.body } : null;
    // Only the NEWEST version counts as "your draft"; once it is published, there is no waiting draft.
    const newest = versions[0];
    const draftSnap = newest && newest.status === "draft" ? parseSnap(newest.body_snapshot) : null;
    const draft = draftSnap ? { ...draftSnap, versionNum: newest.version_num } : null;
    const statusLine = isLive ? (draft ? STATUS.draft : STATUS.live) : STATUS.notPublished;
    return {
      slug,
      label: def?.label || slug,
      live,
      liveIsDefault: !isLive,
      draft,
      statusLine,
      // What the edit form starts with: the draft if there is one, otherwise the live text.
      form: draft || live || { title: "", body: "" },
      versions,
    };
  }

  async function saveDraft(actorId, slug, input) {
    if (!SLUG_RE.test(slug)) return { ok: false, error: "Invalid page slug." };
    const f = cleanFields(input || {});
    if (f.error) return { ok: false, error: f.error };
    return db.transaction(async (trx) => {
      const page = await lockOrCreatePage(trx, actorId, slug, f);
      // Draft only: the `page` row (live text) is deliberately not touched.
      const ver = await insertDraft(trx, actorId, page, f, "page_draft_saved");
      return { ok: true, pageId: page.page_id, versionNum: ver.version_num };
    });
  }

  // Publishes either a chosen version (versionId) or the text in the edit form. Form text becomes
  // a new version first (or reuses the newest draft if it is identical), so history stays complete.
  async function publishPage(actorId, slug, { title, body, versionId } = {}) {
    if (!SLUG_RE.test(slug)) return { ok: false, error: "Invalid page slug." };
    let f = null;
    if (!versionId) {
      f = cleanFields({ title, body });
      if (f.error) return { ok: false, error: f.error };
    }
    return db.transaction(async (trx) => {
      const page = await lockOrCreatePage(trx, actorId, slug, f || { title: "", body: "" });
      let ver;
      if (versionId) {
        ver = await trx("content_version").where({ version_id: versionId, page_id: page.page_id }).first();
        if (!ver) return { ok: false, notFound: true };
      } else {
        const newest = await newestVersion(trx, page.page_id);
        const snap = newest && newest.status === "draft" ? parseSnap(newest.body_snapshot) : null;
        ver = snap && snap.title === f.title && snap.body === f.body ? newest : await insertDraft(trx, actorId, page, f, "page_draft_saved");
      }
      // Re-read the row: a freshly inserted draft only returned its ids.
      const snap = parseSnap((await trx("content_version").where({ version_id: ver.version_id }).first("body_snapshot")).body_snapshot);
      const now = new Date();
      await trx("page").where({ page_id: page.page_id }).update({
        title: snap.title,
        body: snap.body,
        status: "published",
        updated_by_user_id: actorId,
        updated_at: now,
        published_by_user_id: actorId,
        published_at: now,
      });
      await trx("content_version").where({ version_id: ver.version_id }).update({
        status: "published",
        published_by_user_id: actorId,
        published_at: now,
      });
      await audit(trx, {
        userId: actorId,
        action: "publish",
        tableName: "page",
        recordId: page.page_id,
        details: { event: "page_published", slug, version_num: ver.version_num, version_id: ver.version_id },
      });
      return { ok: true, pageId: page.page_id, versionNum: ver.version_num };
    });
  }

  // Restore = copy an old version into a NEW draft. The live text is not changed.
  async function restoreVersion(actorId, slug, versionId) {
    if (!SLUG_RE.test(slug)) return { ok: false, notFound: true };
    return db.transaction(async (trx) => {
      const page = await trx("page").where({ slug }).forUpdate().first();
      if (!page) return { ok: false, notFound: true };
      const ver = await trx("content_version").where({ version_id: versionId, page_id: page.page_id }).first();
      if (!ver) return { ok: false, notFound: true };
      const snap = parseSnap(ver.body_snapshot);
      const created = await insertDraft(trx, actorId, page, snap, "page_version_restored", { restored_from_version: ver.version_num });
      return { ok: true, restoredFrom: ver.version_num, versionNum: created.version_num };
    });
  }

  return { listPages, getPage, saveDraft, publishPage, restoreVersion };
}

module.exports = { createContentService, DEFAULT_PAGES, STATUS };
