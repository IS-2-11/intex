// Site editor: staff (admins only) change the text and photos of public pages by editing the page
// itself, and a SECOND admin must approve a draft before it goes live.
//
// HOW IT IS STORED (no new tables, so it deploys without running SQL on RDS):
//   - Each editable area ("group": home, about, get-involved, footer) is one `page` row with slug
//     `site-<group>`. page.body holds the LIVE overrides as JSON: { "<key>": "<text>", "img:<key>": "<storage key>" }.
//     Only rows with status 'published' are read by the public site.
//   - Every save is a new `content_version` row (status 'draft'). body_snapshot =
//     { title, body: "", blocks: { ...full overrides map... }, review: { state, by, at, note } }.
//     review.state: 'editing' -> 'submitted' (waiting for another admin) -> published, or 'returned'.
//   - Text that was never edited is the default written in the EJS template: t('home.hero.lead', 'default').
//
// TEXT FORMAT: plain text with two marks only, so no HTML is ever stored:
//   **bold**   and   [link text](https://example.org)   (also mailto: and /site-paths). New lines become <br>.
"use strict";

const { audit } = require("./audit");
const { isFormKey } = require("./inquiryForm");

const GROUPS = {
  home: { label: "Home page", path: "/" },
  about: { label: "About page", path: "/about" },
  "get-involved": { label: "Get involved page", path: "/get-involved" },
  contact: { label: "Contact page", path: "/contact" },
  businesses: { label: "Our businesses listing and profile layout", path: "/businesses" },
  impact: { label: "Impact map page", path: "/impact" },
  stories: { label: "Stories pages (education, basic needs, jobs)", path: "/stories/education" },
  "financial-reports": { label: "Yearly financial reports page", path: "/financial-reports" },
  "project-board": { label: "University project board page", path: "/project-board" },
  inquire: { label: "Inquiry form page", path: "/inquire" },
  privacy: { label: "Privacy policy page", path: "/privacy" },
  accessibility: { label: "Accessibility page", path: "/accessibility" },
  footer: { label: "Footer (bottom of every page)", path: "/" },
};

// Which area a public URL belongs to, so "Edit" on any page opens the right one.
function groupForPath(path) {
  const p = String(path || "/");
  if (p === "/") return "home";
  const first = p.split("/")[1];
  if (first === "accountability") return "financial-reports";
  return Object.hasOwn(GROUPS, first) && first !== "home" && first !== "footer" ? first : null;
}

const KEY_RE = /^[a-z0-9-]+(\.[a-z0-9-]+){1,4}$/;
const IMG_FILE_RE = /^site\/[0-9a-f-]{36}\.webp$/;
const MAX_TEXT = 5000;
const SLUG = (group) => `site-${group}`;

const groupOf = (key) => {
  const g = String(key).replace(/^img:/, "").split(".")[0];
  return Object.hasOwn(GROUPS, g) ? g : null;
};

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Only these link targets are allowed: http(s), mailto, or a path on this site.
const SAFE_URL = /^(https?:\/\/[^\s"'<>]+|mailto:[^\s"'<>]+|\/(?!\/)[^\s"'<>]*)$/i;

// Markup -> safe HTML. Everything is escaped first, then **bold** and [text](url) are turned into tags.
function renderMarkup(text) {
  let html = escapeHtml(String(text ?? "").replace(/\r\n?/g, "\n"));
  html = html.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, label, rawUrl) => {
    const url = rawUrl.replace(/&amp;/g, "&");
    if (!SAFE_URL.test(url)) return label;
    const external = /^https?:/i.test(url);
    return `<a href="${escapeHtml(url)}"${external ? ' rel="noopener"' : ""}>${label}</a>`;
  });
  html = html.replace(/\*\*([^*\n](?:[^*\n]|\*(?!\*))*?)\*\*/g, "<strong>$1</strong>");
  return html.replace(/\n/g, "<br>");
}

const parseJson = (s, fallback) => {
  if (s && typeof s === "object") return s;
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
};

function cleanBlocks(input) {
  const out = {};
  if (!input || typeof input !== "object") return { error: "Nothing to save." };
  const entries = Object.entries(input);
  if (entries.length > 300) return { error: "Too many changes at once." };
  for (const [key, value] of entries) {
    const bare = key.replace(/^img:/, "");
    if (!KEY_RE.test(bare) || !groupOf(key)) return { error: `Unknown text spot: ${key}` };
    if (key.startsWith("img:")) {
      if (!IMG_FILE_RE.test(String(value))) return { error: "Unknown image." };
      out[key] = String(value);
    } else {
      const text = String(value ?? "").replace(/\r\n?/g, "\n").replace(/ /g, " ").trim();
      if (!text) return { error: "A text spot can't be empty. Undo the change or type some text." };
      const maxLength = isFormKey(key) ? 12000 : MAX_TEXT;
      if (text.length > maxLength) return { error: `Each text spot can hold up to ${maxLength} characters.` };
      out[key] = text;
    }
  }
  return { blocks: out };
}

function statusFor(page, draft) {
  if (draft) {
    const r = draft.review || {};
    if (r.state === "submitted") return { code: "submitted", line: "Waiting for another admin to approve" };
    if (r.state === "returned") return { code: "returned", line: "Sent back for changes" };
    return { code: "editing", line: "Draft (not submitted yet)" };
  }
  return page && page.status === "published" ? { code: "live", line: "Live" } : { code: "default", line: "Original text (never edited)" };
}

function createSiteText({ db }) {
  // Live overrides for every group, merged into one map. Small: a few KB.
  async function liveMap() {
    const rows = await db("page").where("slug", "like", "site-%").where({ status: "published" }).select("slug", "body");
    const map = {};
    for (const r of rows) Object.assign(map, parseJson(r.body, {}));
    return map;
  }

  async function newestDraft(q, pageId) {
    const v = await q("content_version").where({ page_id: pageId }).orderBy("version_num", "desc").first();
    if (!v || v.status !== "draft") return null;
    const snap = parseJson(v.body_snapshot, {});
    return { versionId: v.version_id, versionNum: v.version_num, savedBy: v.saved_by_user_id, savedAt: v.saved_at, blocks: snap.blocks || {}, review: snap.review || { state: "editing" }, originals: snap.originals || {} };
  }

  // Live map with every group's waiting draft laid on top (what an admin sees in edit / preview mode).
  async function draftMap() {
    const pages = await db("page").where("slug", "like", "site-%").select("page_id", "slug", "body", "status");
    const map = {};
    for (const p of pages) {
      if (p.status === "published") Object.assign(map, parseJson(p.body, {}));
      const d = await newestDraft(db, p.page_id);
      if (d) Object.assign(map, d.blocks);
    }
    return map;
  }

  async function lockOrCreate(trx, actorId, group) {
    let page = await trx("page").where({ slug: SLUG(group) }).forUpdate().first();
    if (!page) {
      await trx("page").insert({
        slug: SLUG(group), title: GROUPS[group].label, body: "{}", status: "draft", updated_by_user_id: actorId,
      }).onConflict("slug").ignore();
      page = await trx("page").where({ slug: SLUG(group) }).forUpdate().first();
    }
    return page;
  }

  async function addVersion(trx, actorId, page, blocks, review, event, extra = {}, originals = {}) {
    const { max } = await trx("content_version").where({ page_id: page.page_id }).max({ max: "version_num" }).first();
    const versionNum = (max || 0) + 1;
    const [ver] = await trx("content_version").insert({
      page_id: page.page_id,
      version_num: versionNum,
      status: "draft",
      saved_by_user_id: actorId,
      saved_at: new Date(),
      body_snapshot: JSON.stringify({ title: page.title, body: "", blocks, review, originals }),
    }).returning(["version_id", "version_num"]);
    await audit(trx, { userId: actorId, action: "update", tableName: "page", recordId: page.page_id, details: { event, slug: page.slug, version_num: versionNum, ...extra } });
    return ver;
  }

  // changes: { key: text | "img:key": storageKey }. Split by group; each group gets a new draft version
  // holding its live text + earlier draft + these changes. Saving again takes a submitted draft back to
  // "editing", so nobody approves text that changed after it was submitted.
  // originals: the text each changed spot showed before (sent by the editor), so reviewers see
  // "before" even for built-in text that was never stored.
  async function saveChanges(actorId, changes, originals = {}, expected = {}) {
    const c = cleanBlocks(changes);
    if (c.error) return { ok: false, error: c.error };
    const byGroup = {};
    for (const [k, v] of Object.entries(c.blocks)) (byGroup[groupOf(k)] ||= {})[k] = v;
    if (!Object.keys(byGroup).length) return { ok: false, error: "There were no changes to save." };
    return db.transaction(async (trx) => {
      const saved = [];
      for (const [group, blocks] of Object.entries(byGroup)) {
        const page = await lockOrCreate(trx, actorId, group);
        const live = page.status === "published" ? parseJson(page.body, {}) : {};
        const draft = await newestDraft(trx, page.page_id);
        const current = { ...live, ...(draft ? draft.blocks : {}) };
        if (Object.keys(blocks).some((key) => Object.hasOwn(expected, key) && current[key] !== expected[key])) {
          return { ok: false, error: "Another administrator changed this draft. Check the latest version and try again." };
        }
        const merged = { ...current, ...blocks };
        const before = { ...(draft ? draft.originals : {}) };
        for (const k of Object.keys(blocks)) {
          const o = originals && typeof originals[k] === "string" ? originals[k].slice(0, MAX_TEXT) : null;
          if (!(k in before) && !(k in live) && o !== null) before[k] = o;
        }
        const ver = await addVersion(trx, actorId, page, merged, { state: "editing" }, "site_draft_saved", { keys: Object.keys(blocks).slice(0, 50) }, before);
        saved.push({ group, versionNum: ver.version_num });
      }
      return { ok: true, saved };
    });
  }

  async function setReview(actorId, group, fn) {
    if (!GROUPS[group]) return { ok: false, notFound: true };
    return db.transaction(async (trx) => {
      const page = await trx("page").where({ slug: SLUG(group) }).forUpdate().first();
      if (!page) return { ok: false, error: "There is no draft for this page." };
      const draft = await newestDraft(trx, page.page_id);
      if (!draft) return { ok: false, error: "There is no draft for this page." };
      return fn(trx, page, draft);
    });
  }

  async function submit(actorId, group) {
    return setReview(actorId, group, async (trx, page, draft) => {
      if (draft.review.state === "submitted") return { ok: false, error: "This draft is already waiting for approval." };
      const review = { state: "submitted", by: actorId, at: new Date().toISOString() };
      const snap = { title: page.title, body: "", blocks: draft.blocks, review, originals: draft.originals };
      await trx("content_version").where({ version_id: draft.versionId }).update({ body_snapshot: JSON.stringify(snap) });
      await audit(trx, { userId: actorId, action: "update", tableName: "page", recordId: page.page_id, details: { event: "site_draft_submitted", slug: page.slug, version_num: draft.versionNum } });
      return { ok: true, versionNum: draft.versionNum };
    });
  }

  async function sendBack(actorId, group, note) {
    const cleanNote = String(note ?? "").trim().slice(0, 1000);
    return setReview(actorId, group, async (trx, page, draft) => {
      if (draft.review.state !== "submitted") return { ok: false, error: "Only a submitted draft can be sent back." };
      const review = { state: "returned", by: draft.review.by, returnedBy: actorId, at: new Date().toISOString(), note: cleanNote };
      await trx("content_version").where({ version_id: draft.versionId }).update({ body_snapshot: JSON.stringify({ title: page.title, body: "", blocks: draft.blocks, review, originals: draft.originals }) });
      await audit(trx, { userId: actorId, action: "update", tableName: "page", recordId: page.page_id, details: { event: "site_draft_returned", slug: page.slug, version_num: draft.versionNum } });
      return { ok: true, versionNum: draft.versionNum };
    });
  }

  // Two-person rule: the admin who submitted the draft can't approve it. Team decision 12-03 (before the
  // freeze): OFF for now so one admin can publish; set SITE_REQUIRE_SECOND_ADMIN=1 to turn it back on.
  async function approve(actorId, group) {
    return setReview(actorId, group, async (trx, page, draft) => {
      if (draft.review.state !== "submitted") return { ok: false, error: "This draft has not been submitted for approval yet." };
      if (secondAdminRequired() && Number(draft.review.by) === Number(actorId)) return { ok: false, error: "You submitted this draft, so another admin has to approve it." };
      const now = new Date();
      await trx("page").where({ page_id: page.page_id }).update({
        body: JSON.stringify(draft.blocks), status: "published", updated_by_user_id: actorId, updated_at: now, published_by_user_id: actorId, published_at: now,
      });
      const review = { ...draft.review, state: "approved", approvedBy: actorId, approvedAt: now.toISOString() };
      await trx("content_version").where({ version_id: draft.versionId }).update({
        status: "published", published_by_user_id: actorId, published_at: now,
        body_snapshot: JSON.stringify({ title: page.title, body: "", blocks: draft.blocks, review, originals: draft.originals }),
      });
      await audit(trx, { userId: actorId, action: "publish", tableName: "page", recordId: page.page_id, details: { event: "site_draft_approved", slug: page.slug, version_num: draft.versionNum, submitted_by: draft.review.by } });
      return { ok: true, versionNum: draft.versionNum };
    });
  }

  // Throw away the waiting draft. The live text is not changed.
  async function discard(actorId, group) {
    return setReview(actorId, group, async (trx, page, draft) => {
      // Every draft saved since the last publish goes (older saves are already inside the newest one).
      const { max } = await trx("content_version").where({ page_id: page.page_id, status: "published" }).max({ max: "version_num" }).first();
      await trx("content_version").where({ page_id: page.page_id, status: "draft" }).where("version_num", ">", max || 0).del();
      await audit(trx, { userId: actorId, action: "delete", tableName: "page", recordId: page.page_id, details: { event: "site_draft_discarded", slug: page.slug, version_num: draft.versionNum } });
      return { ok: true };
    });
  }

  // Restore (12-04): copy an older published version, or the original built-in text (versionNum 0 =
  // no overrides), into a NEW draft. Nothing changes on the live site until the draft is approved, so
  // undoing a published change uses the same review step as any other edit.
  async function restore(actorId, group, versionNum) {
    if (!GROUPS[group]) return { ok: false, notFound: true };
    const num = Number(versionNum);
    if (!Number.isInteger(num) || num < 0) return { ok: false, notFound: true };
    return db.transaction(async (trx) => {
      const page = await trx("page").where({ slug: SLUG(group) }).forUpdate().first();
      if (!page) return { ok: false, error: "This page has never been edited, so there is nothing to restore." };
      let blocks = {};
      let originals = {};
      if (num > 0) {
        const ver = await trx("content_version").where({ page_id: page.page_id, version_num: num, status: "published" }).first();
        if (!ver) return { ok: false, error: "Only a version that was published can be restored." };
        const snap = parseJson(ver.body_snapshot, {});
        blocks = snap.blocks || {};
        originals = snap.originals || {};
      }
      // Keep the "before" text of every spot so the review table can still show the original wording.
      const current = await newestDraft(trx, page.page_id);
      originals = { ...(current ? current.originals : {}), ...originals };
      const ver = await addVersion(trx, actorId, page, blocks, { state: "editing" }, "site_version_restored", { restored_from_version: num }, originals);
      return { ok: true, versionNum: ver.version_num };
    });
  }

  // One step for a single admin when the second-admin rule is off: submit and approve together.
  async function publishNow(actorId, group) {
    if (secondAdminRequired()) return { ok: false, error: "Another admin has to approve this draft. Submit it for review instead." };
    const draft = await detail(group);
    if (!draft) return { ok: false, notFound: true };
    if (!draft.draft) return { ok: false, error: "There is no draft for this page." };
    if (draft.draft.review.state !== "submitted") {
      const sub = await submit(actorId, group);
      if (!sub.ok) return sub;
    }
    return approve(actorId, group);
  }

  async function names(ids) {
    const list = [...new Set(ids.filter(Boolean).map(Number))];
    if (!list.length) return new Map();
    const rows = await db("staff_user").whereIn("user_id", list).select("user_id", "first_name", "last_name");
    return new Map(rows.map((r) => [r.user_id, `${r.first_name} ${r.last_name}`]));
  }

  async function overview() {
    const pages = await db("page").where("slug", "like", "site-%").select("*");
    const out = [];
    for (const [group, g] of Object.entries(GROUPS)) {
      const page = pages.find((p) => p.slug === SLUG(group));
      const draft = page ? await newestDraft(db, page.page_id) : null;
      out.push({ group, ...g, page, draft, status: statusFor(page, draft) });
    }
    const who = await names(out.flatMap((o) => [o.draft?.review?.by, o.draft?.savedBy, o.page?.published_by_user_id]));
    return out.map((o) => ({ ...o, submittedByName: who.get(Number(o.draft?.review?.by)), savedByName: who.get(Number(o.draft?.savedBy)), publishedByName: who.get(Number(o.page?.published_by_user_id)) }));
  }

  // One group's review screen: every changed spot (live vs draft) and the version history.
  async function detail(group) {
    if (!GROUPS[group]) return null;
    const page = await db("page").where({ slug: SLUG(group) }).first();
    const draft = page ? await newestDraft(db, page.page_id) : null;
    const live = page && page.status === "published" ? parseJson(page.body, {}) : {};
    // Keys only in the live map are spots the draft puts back to the original built-in text (after: null).
    const changes = draft
      ? [...new Set([...Object.keys(draft.blocks), ...Object.keys(live)])].filter((k) => draft.blocks[k] !== live[k]).sort().map((k) => ({
          key: k, isImage: k.startsWith("img:"), before: live[k] ?? draft.originals[k] ?? null, after: draft.blocks[k] ?? null,
          originalText: draft.originals[k] ?? null,
        }))
      : [];
    const versions = page
      ? await db("content_version as cv").join("staff_user as u", "u.user_id", "cv.saved_by_user_id").where("cv.page_id", page.page_id)
        .orderBy("cv.version_num", "desc").limit(30).select("cv.version_num", "cv.status", "cv.saved_at", "cv.published_at", "cv.body_snapshot", "u.first_name", "u.last_name")
      : [];
    const who = await names([draft?.review?.by, draft?.review?.returnedBy]);
    return {
      group, ...GROUPS[group], page, draft, changes, versions, status: statusFor(page, draft),
      submittedByName: who.get(Number(draft?.review?.by)), returnedByName: who.get(Number(draft?.review?.returnedBy)),
    };
  }

  return { liveMap, draftMap, saveChanges, submit, sendBack, approve, discard, restore, publishNow, overview, detail };
}

// Read on every call so a changed environment property takes effect without a code change.
const secondAdminRequired = () => process.env.SITE_REQUIRE_SECOND_ADMIN === "1";

module.exports = { secondAdminRequired, createSiteText, renderMarkup, cleanBlocks, GROUPS, IMG_FILE_RE, KEY_RE, groupOf, groupForPath };
