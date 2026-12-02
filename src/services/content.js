// A-02: website page editing with drafts, publishing, and version history (page + content_version).
"use strict";

const { audit } = require("./audit");

const DEFAULT_PAGES = [
  {
    slug: "home",
    label: "Home page community update",
    title: "Recent community highlights",
    body: "Use this space to share a verified highlight on the public home page.",
  },
  {
    slug: "about",
    label: "About us page introduction",
    title: "Partnering with Solomon Islands communities",
    body: "Solomon Rise & Care Association partners with local communities to expand opportunities, strengthen families, and build lasting self-reliance across the Solomon Islands.",
  },
];

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,78}[a-z0-9]?$/;

function createContentService({ db }) {
  async function listPages() {
    const rows = await db("page as p")
      .leftJoin("staff_user as u", "u.user_id", "p.updated_by_user_id")
      .orderBy("p.slug")
      .select("p.*", "u.first_name", "u.last_name");
    const bySlug = new Map(rows.map((r) => [r.slug, r]));
    const defaults = DEFAULT_PAGES.map((d) => bySlug.get(d.slug) || { slug: d.slug, title: d.title, body: d.body, status: "uninitialized", label: d.label });
    const extras = rows.filter((r) => !DEFAULT_PAGES.some((d) => d.slug === r.slug));
    return [...defaults, ...extras];
  }

  async function getPage(slug) {
    if (!SLUG_RE.test(slug)) return null;
    const row = await db("page").where({ slug }).first();
    const def = DEFAULT_PAGES.find((d) => d.slug === slug);
    const versions = row
      ? await db("content_version as cv")
        .join("staff_user as u", "u.user_id", "cv.saved_by_user_id")
        .where("cv.page_id", row.page_id)
        .orderBy("cv.version_num", "desc")
        .select("cv.version_id", "cv.version_num", "cv.status", "cv.saved_at", "cv.published_at", "cv.body_snapshot", "u.first_name", "u.last_name")
      : [];
    if (!row && !def) return null;
    return {
      slug,
      label: def?.label || slug,
      page: row || { slug, title: def.title, body: def.body, status: "draft" },
      versions,
    };
  }

  async function saveDraft(actorId, slug, { title, body }) {
    if (!SLUG_RE.test(slug)) return { ok: false, error: "Invalid page slug." };
    const cleanTitle = String(title || "").trim();
    const cleanBody = String(body || "").replace(/\r\n?/g, "\n").trim();
    if (!cleanTitle || cleanTitle.length > 150) return { ok: false, error: "Title is required (up to 150 characters)." };
    if (!cleanBody || cleanBody.length > 20000) return { ok: false, error: "Body is required (up to 20,000 characters)." };

    return db.transaction(async (trx) => {
      let page = await trx("page").where({ slug }).forUpdate().first();
      const now = new Date();
      if (!page) {
        [page] = await trx("page").insert({
          slug,
          title: cleanTitle,
          body: cleanBody,
          status: "draft",
          updated_by_user_id: actorId,
          updated_at: now,
        }).returning("*");
      } else {
        // Keep published status intact if already published, or mark draft; wait: editing the live row updates draft/working copy.
        // To ensure drafts don't overwrite published content silently, keep page status 'draft' when saving a draft if not yet published,
        // or store snapshot in content_version and update working page row as draft.
        [page] = await trx("page").where({ page_id: page.page_id }).update({
          title: cleanTitle,
          body: cleanBody,
          status: "draft",
          updated_by_user_id: actorId,
          updated_at: now,
          published_by_user_id: null,
          published_at: null,
        }).returning("*");
      }
      const { max } = await trx("content_version").where({ page_id: page.page_id }).max({ max: "version_num" }).first();
      const versionNum = (max || 0) + 1;
      const [ver] = await trx("content_version").insert({
        page_id: page.page_id,
        version_num: versionNum,
        status: "draft",
        saved_by_user_id: actorId,
        saved_at: now,
        body_snapshot: JSON.stringify({ title: cleanTitle, body: cleanBody }),
      }).returning("version_id");
      await audit(trx, {
        userId: actorId,
        action: "update",
        tableName: "page",
        recordId: page.page_id,
        details: { event: "page_draft_saved", slug, version_num: versionNum, version_id: ver.version_id },
      });
      return { ok: true, pageId: page.page_id, versionNum };
    });
  }

  async function publishPage(actorId, slug, { title, body } = {}) {
    if (!SLUG_RE.test(slug)) return { ok: false, error: "Invalid page slug." };
    return db.transaction(async (trx) => {
      let page = await trx("page").where({ slug }).forUpdate().first();
      const now = new Date();
      const cleanTitle = title !== undefined ? String(title).trim() : page?.title;
      const cleanBody = body !== undefined ? String(body).replace(/\r\n?/g, "\n").trim() : page?.body;
      if (!cleanTitle || cleanTitle.length > 150) return { ok: false, error: "Title is required (up to 150 characters)." };
      if (!cleanBody || cleanBody.length > 20000) return { ok: false, error: "Body is required (up to 20,000 characters)." };

      if (!page) {
        [page] = await trx("page").insert({
          slug,
          title: cleanTitle,
          body: cleanBody,
          status: "published",
          updated_by_user_id: actorId,
          updated_at: now,
          published_by_user_id: actorId,
          published_at: now,
        }).returning("*");
      } else {
        [page] = await trx("page").where({ page_id: page.page_id }).update({
          title: cleanTitle,
          body: cleanBody,
          status: "published",
          updated_by_user_id: actorId,
          updated_at: now,
          published_by_user_id: actorId,
          published_at: now,
        }).returning("*");
      }
      const { max } = await trx("content_version").where({ page_id: page.page_id }).max({ max: "version_num" }).first();
      const versionNum = (max || 0) + 1;
      await trx("content_version").insert({
        page_id: page.page_id,
        version_num: versionNum,
        status: "published",
        saved_by_user_id: actorId,
        saved_at: now,
        published_by_user_id: actorId,
        published_at: now,
        body_snapshot: JSON.stringify({ title: cleanTitle, body: cleanBody }),
      });
      await audit(trx, {
        userId: actorId,
        action: "publish",
        tableName: "page",
        recordId: page.page_id,
        details: { event: "page_published", slug, version_num: versionNum },
      });
      return { ok: true, pageId: page.page_id, versionNum };
    });
  }

  async function restoreVersion(actorId, slug, versionId) {
    return db.transaction(async (trx) => {
      const page = await trx("page").where({ slug }).forUpdate().first();
      if (!page) return { ok: false, notFound: true };
      const ver = await trx("content_version").where({ version_id: versionId, page_id: page.page_id }).first();
      if (!ver) return { ok: false, notFound: true };
      const snap = typeof ver.body_snapshot === "string" ? JSON.parse(ver.body_snapshot) : ver.body_snapshot;
      const now = new Date();
      await trx("page").where({ page_id: page.page_id }).update({
        title: snap.title,
        body: snap.body,
        status: "draft",
        updated_by_user_id: actorId,
        updated_at: now,
        published_by_user_id: null,
        published_at: null,
      });
      const { max } = await trx("content_version").where({ page_id: page.page_id }).max({ max: "version_num" }).first();
      const versionNum = (max || 0) + 1;
      await trx("content_version").insert({
        page_id: page.page_id,
        version_num: versionNum,
        status: "draft",
        saved_by_user_id: actorId,
        saved_at: now,
        body_snapshot: JSON.stringify({ title: snap.title, body: snap.body }),
      });
      await audit(trx, {
        userId: actorId,
        action: "update",
        tableName: "page",
        recordId: page.page_id,
        details: { event: "page_version_restored", slug, restored_from_version: ver.version_num, new_version_num: versionNum },
      });
      return { ok: true, restoredFrom: ver.version_num, versionNum };
    });
  }

  return { listPages, getPage, saveDraft, publishPage, restoreVersion };
}

module.exports = { createContentService, DEFAULT_PAGES };
