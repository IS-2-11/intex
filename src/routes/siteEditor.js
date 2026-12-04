// Site editor (admins only): edit text and photos ON the public page, then a second admin approves.
//   /about?edit=about       the real page with that area's editable spots outlined (admins only)
//   /about?preview=1        the real page showing waiting drafts, read only (admins only)
//   /admin/site-editor      list of editable areas, their status and the approval queue
//   /admin/site-editor/:g   one area: what changed (live vs draft), approve / send back / discard, history
// Storage and the two-person rule are in src/services/siteText.js.
"use strict";

const crypto = require("node:crypto");
const express = require("express");
const { requireRole, requirePublish, requireCsrf } = require("../middleware/auth");
const { createSiteText, renderMarkup, GROUPS, KEY_RE, groupOf, groupForPath, secondAdminRequired } = require("../services/siteText");
const {
  MAX_QUESTIONS, LABEL_LIMIT, MAX_OPTIONS, readOptions, OPTIONAL, PROMPTS, TYPES, readInquiryForm, describeInquiryForm, inquiryFormView,
  newFormSlug, formKey, formPath, slugFromPath, isFormKey, listInquiryForms,
  FIELD_WIDTHS, FORM_WIDTHS, TEXT_HEIGHTS, inquiryWidgets, updateInquiryLayout,
} = require("../services/inquiryForm");
const INQUIRY_FORM_PATH = "/site-editor/inquiry-form";
const INQUIRY_FORM_EDIT_PATH = INQUIRY_FORM_PATH + "/edit";

function inquiryFormEditorUrl(slug, saved = false) {
  const query = new URLSearchParams({ ...(slug ? { form: slug } : {}), ...(saved ? { saved: "1" } : {}) });
  return `/admin${INQUIRY_FORM_EDIT_PATH}${query.size ? "?" + query : ""}`;
}
const layoutToken = (value) => crypto.createHash("sha256").update(value ?? "").digest("base64url");

const escapeAttr = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const isAdmin = (req) => req.user && req.user.role_name === "admin";
// Return to any public page path (never /admin, never another site).
const safeReturn = (p) => (typeof p === "string" && /^\/[a-z0-9/-]*$/.test(p) && !p.startsWith("//") && !p.startsWith("/admin") ? p : "/");

// Puts t(), siteImg(), siteImgCustom() and seImg() on res.locals for public pages.
function siteTextLocals({ db }) {
  const siteText = createSiteText({ db });
  return async (req, res, next) => {
    const mode = isAdmin(req) && req.method === "GET" ? (req.query.edit ? "edit" : req.query.preview === "1" ? "preview" : null) : null;
    // ?edit=<area> makes only that area's text editable (so ?edit=footer touches only the footer).
    const editGroup = mode === "edit" ? (Object.hasOwn(GROUPS, String(req.query.edit)) ? String(req.query.edit) : groupForPath(req.path)) : null;
    let map = {};
    try {
      map = mode ? await siteText.draftMap() : await siteText.liveMap();
    } catch {
      map = {}; // the page still works with its built-in text
    }
    if (/^\/(inquire|contact)(\/|$)/i.test(req.path)) {
      const slug = slugFromPath(req.path.toLowerCase());
      res.locals.inquiryForm = inquiryFormView(readInquiryForm(map[formKey(slug)]));
      res.locals.inquiryFormAction = formPath(slug);
      res.locals.inquiryFormEditorUrl = inquiryFormEditorUrl(slug);
    }
    const edit = mode === "edit" && Boolean(editGroup);
    const editable = (key) => edit && groupOf(key) === editGroup;
    res.locals.siteEditMode = mode;
    res.locals.siteEditMode = mode === "edit" && !edit ? null : mode; // a page with nothing editable just shows normally
    if (edit) {
      res.locals.siteEditGroup = editGroup;
      res.locals.siteEditGroupLabel = GROUPS[editGroup].label;
      res.locals.siteEditSaved = req.query.saved === "1";
      res.locals.siteEditError = req.session?.siteEditorError || null;
      if (req.session?.siteEditorError) delete req.session.siteEditorError;
      res.locals.siteEditReturn = safeReturn(req.path);
    }
    res.locals.t = (key, fallback) => {
      const value = Object.hasOwn(map, key) ? map[key] : fallback;
      const html = renderMarkup(value);
      if (!editable(key)) return html;
      return `<span class="se-block" data-se-key="${escapeAttr(key)}" data-se-original="${escapeAttr(value)}">${html}</span>`;
    };
    res.locals.siteExtraText = (businessId) => {
      if (res.statusCode !== 200) return null;
      const path = req.path.toLowerCase();
      const group = groupForPath(path);
      if (!group) return null;
      // Business IDs keep the added paragraphs attached when a profile is renamed.
      const page = businessId ? `business-${businessId}` : path.split("/").filter(Boolean).slice(1).join("-") || "page";
      const prefix = `${group}.extra.${page}.`;
      const keys = Object.keys(map).filter((key) => key.startsWith(prefix) && /^p-[a-z0-9-]+$/.test(key.slice(prefix.length))).sort();
      const addPrefix = editGroup === group && KEY_RE.test(prefix + "p-example") ? prefix : null;
      return { keys, addPrefix };
    };
    res.locals.siteImgCustom = (key) => Object.hasOwn(map, `img:${key}`);
    res.locals.siteImg = (key, fallback) => (Object.hasOwn(map, `img:${key}`) ? `/site-images/${map[`img:${key}`].slice(5)}` : fallback);
    res.locals.seImg = (key) => (editable(key) ? ` data-se-img="${escapeAttr(key)}"` : "");
    next();
  };
}

function createSiteEditorRouter({ db, csrf, storage }) {
  const router = express.Router();
  const siteText = createSiteText({ db });
  const admin = requireRole("admin");
  const checkCsrf = requireCsrf(csrf);
  const notFound = (res) => res.status(404).render("errors/404", { title: "Not found", pageClass: "page-error" });

  const takeError = (req) => {
    const e = req.session?.siteEditorError || null;
    if (e) delete req.session.siteEditorError;
    return e;
  };

  const NOTICES = {
    saved: "Draft saved. The public website has not changed.",
    approved: "Approved and published. The change is live on the website now.",
    returned: "Sent back to the author with your note.",
    discarded: "Draft thrown away. The website still shows the live text.",
    restored: "Restored as a new draft. The website has not changed yet: check the changes below, then publish it.",
  };
  // "Submitted" depends on the second-admin switch (read on every request, like secondAdminRequired()).
  const noticeFor = (key) => key === "submitted"
    ? (secondAdminRequired() ? "Submitted. Another admin now has to approve it before it goes live." : "Submitted. Click Approve and publish below to put it live.")
    : NOTICES[key] || null;

  router.get("/site-editor", admin, async (req, res) => {
    res.render("admin/site-editor", {
      title: "Site editor", pageClass: "page-admin", areas: await siteText.overview(),
      notice: noticeFor(req.query.done), me: req.user.user_id,
    });
  });

  async function loadInquiryForms() {
    const [draft, live] = await Promise.all([siteText.draftMap(), siteText.liveMap()]);
    return { draft, forms: listInquiryForms(draft, live) };
  }

  const renderInquiryForms = (res, directory, { error = null, titleInput = "" } = {}) =>
    res.status(error ? 422 : 200).render("admin/inquiry-form-list", {
      title: "Form editor", pageClass: "page-admin", forms: directory.forms,
      editFormUrl: inquiryFormEditorUrl, labelLimit: LABEL_LIMIT, error, titleInput,
    });

  const renderInquiryForm = (res, directory, slug, { error = null, saved = false } = {}) => {
    const selected = directory.forms.find((entry) => entry.slug === slug);
    if (!selected) return notFound(res);
    const form = readInquiryForm(directory.draft[formKey(slug)]);
    return res.status(error ? 422 : 200).render("admin/inquiry-form-editor", {
      title: "Form editor", pageClass: "page-admin", form, selected,
      optional: OPTIONAL, prompts: PROMPTS, questionTypes: TYPES, labelLimit: LABEL_LIMIT,
      widgets: inquiryWidgets(form), fieldWidths: FIELD_WIDTHS, formWidths: FORM_WIDTHS, textHeights: TEXT_HEIGHTS,
      layoutToken: layoutToken(directory.draft[formKey(slug)]),
      canAdd: form.questions.length < MAX_QUESTIONS, maxOptions: MAX_OPTIONS, error, saved,
    });
  };
  router.get(INQUIRY_FORM_PATH, admin, async (req, res) => {
    // Keep bookmarks from when a selected form was opened below the list.
    if (Object.hasOwn(req.query, "form") || req.query.saved === "1") {
      return res.redirect(302, inquiryFormEditorUrl(String(req.query.form || ""), req.query.saved === "1"));
    }
    return renderInquiryForms(res, await loadInquiryForms());
  });
  router.get(INQUIRY_FORM_EDIT_PATH, admin, async (req, res) => {
    const directory = await loadInquiryForms();
    return renderInquiryForm(res, directory, String(req.query.form || ""), { saved: req.query.saved === "1" });
  });
  router.post(INQUIRY_FORM_PATH, admin, checkCsrf, async (req, res) => {
    const directory = await loadInquiryForms();
    let slug = String(req.body.form_slug || "");
    if (!directory.forms.some((entry) => entry.slug === slug)) return notFound(res);
    const creating = req.body.action === "create-form";
    const title = String(req.body.title ?? "").trim();
    const renderError = (current, message) => creating
      ? renderInquiryForms(res, current, { error: message, titleInput: title })
      : renderInquiryForm(res, current, slug, { error: message });
    const error = (message) => renderError(directory, message);
    if (creating) {
      const requestedSlug = newFormSlug(title);
      if (!requestedSlug || title.length > LABEL_LIMIT) return error("Enter a form name with at least one letter or number.");
      if (directory.forms.some((entry) => entry.slug === requestedSlug)) return error("A form already uses that address. Choose a different name.");
      slug = requestedSlug;
    }
    const key = formKey(slug);
    const before = directory.draft[key];
    const form = readInquiryForm(before);
    if (creating) {
      form.title = title;
    } else if (req.body.action === "layout") {
      if (req.body.layout_token !== layoutToken(before)) {
        return error("This form changed while you were editing. Check the latest layout and try again.");
      }
      const failure = updateInquiryLayout(form, req.body);
      if (failure) return error(failure);
    } else if (req.body.action === "built-in") {
      if (slug && (!title || title.length > LABEL_LIMIT)) return error("Enter a valid title for this form.");
      if (slug) form.title = title;
      form.hidden = Object.keys(OPTIONAL).filter((field) => req.body["show_" + field] !== "1");
      form.labels = {};
      for (const [field, defaultLabel] of Object.entries(PROMPTS)) {
        const label = String(req.body["label_" + field] ?? "").trim().slice(0, LABEL_LIMIT);
        if (label && label !== defaultLabel) form.labels[field] = label;
      }
    } else {
      const id = String(req.body.question_id ?? "");
      const current = form.questions.find((q) => q.id === id);
      if (id && !current) return error("That question is no longer in the draft.");
      if (req.body.action === "remove" && current) {
        form.questions = form.questions.filter((q) => q !== current);
      } else {
        const label = String(req.body.label ?? "").trim();
        const type = String(req.body.type ?? "");
        if (!label || label.length > LABEL_LIMIT || !Object.hasOwn(TYPES, type)) {
          return error("Enter a question and choose a valid answer format.");
        }
        if (!current && form.questions.length >= MAX_QUESTIONS) {
          return error(`You can add up to ${MAX_QUESTIONS} custom questions.`);
        }
        if (!await db.schema.hasColumn("inquiry", "custom_answers")) {
          return error("Apply the inquiry answers database migration before adding custom questions.");
        }
        // Choice questions carry their own options (one per line in the editor); other types store none.
        const options = type === "choice" ? readOptions(req.body.options) : null;
        if (options && options.length < 2) {
          return error(`List at least two options for a choice question, one per line (up to ${MAX_OPTIONS}).`);
        }
        const question = { label, type, required: req.body.required === "1", ...(options ? { options } : {}) };
        if (current && !options) delete current.options;
        if (current) Object.assign(current, question);
        else form.questions.push({ id: crypto.randomBytes(6).toString("hex"), ...question });
      }
    }
    const saved = await siteText.saveChanges(req.user.user_id, { [key]: JSON.stringify(form) }, {}, { [key]: before });
    if (!saved.ok) return renderError(await loadInquiryForms(), saved.error);
    return res.redirect(303, inquiryFormEditorUrl(slug, true));
  });

  router.get("/site-editor/:group", admin, async (req, res) => {
    const d = await siteText.detail(req.params.group);
    if (!d) return notFound(res);
    res.render("admin/site-editor-review", {
      title: `Site editor: ${d.label}`, pageClass: "page-admin", d, me: req.user.user_id,
      canPublish: req.user.can_publish === true, renderMarkup, isFormKey, describeInquiryForm,
      notice: noticeFor(req.query.done), error: takeError(req),
    });
  });

  // Save from the on-page editor. `changes` is JSON { key: text } of only the spots that changed.
  router.post("/site-editor/save", admin, checkCsrf, async (req, res) => {
    const back = safeReturn(req.body.return);
    const group = Object.hasOwn(GROUPS, String(req.body.group)) ? String(req.body.group) : "1";
    let changes;
    try {
      changes = JSON.parse(String(req.body.changes || "{}"));
    } catch {
      changes = null;
    }
    let originals = {};
    try {
      originals = JSON.parse(String(req.body.originals || "{}"));
    } catch {
      originals = {};
    }
    const result = await siteText.saveChanges(req.user.user_id, changes, originals);
    if (!result.ok) req.session.siteEditorError = result.error; // shown once; never free text in the URL
    res.redirect(303, `${back}?edit=${group}${result.ok ? "&saved=1" : ""}`);
  });

  const act = (fn, done) => async (req, res) => {
    const result = await fn(req);
    if (result.notFound) return notFound(res);
    const g = encodeURIComponent(req.params.group);
    if (!result.ok) {
      req.session.siteEditorError = result.error;
      return res.redirect(303, `/admin/site-editor/${g}`);
    }
    // Stay on this page's review screen, where the result, the history and Restore are (12-04 feedback).
    return res.redirect(303, `/admin/site-editor/${g}?done=${done}`);
  };
  router.post("/site-editor/:group/submit", admin, checkCsrf, act((req) => siteText.submit(req.user.user_id, req.params.group), "submitted"));
  router.post("/site-editor/:group/approve", admin, requirePublish, checkCsrf, act((req) => siteText.approve(req.user.user_id, req.params.group), "approved"));
  router.post("/site-editor/:group/send-back", admin, checkCsrf, act((req) => siteText.sendBack(req.user.user_id, req.params.group, req.body.note), "returned"));
  router.post("/site-editor/:group/discard", admin, checkCsrf, act((req) => siteText.discard(req.user.user_id, req.params.group), "discarded"));
  // 12-04: undo a published change (restore an older version as a draft) and one-step publishing.
  router.post("/site-editor/:group/restore/:num", admin, checkCsrf, act((req) => siteText.restore(req.user.user_id, req.params.group, req.params.num), "restored"));
  router.post("/site-editor/:group/publish-now", admin, requirePublish, checkCsrf, act((req) => siteText.publishNow(req.user.user_id, req.params.group), "approved"));

  // Photo upload from the on-page editor. The browser has already resized it and turned it into WebP.
  // The CSRF token comes in a header (the body is the image), so it is copied where requireCsrf looks.
  router.post(
    "/site-editor/image/:key",
    admin,
    (req, res, next) => {
      req.body = { _csrf: req.get("x-csrf-token") };
      next();
    },
    checkCsrf,
    express.raw({ type: "image/webp", limit: "4mb" }),
    async (req, res) => {
      const key = String(req.params.key);
      if (!KEY_RE.test(key) || !groupOf(key)) return res.status(400).json({ error: "Unknown image spot." });
      const body = req.body;
      // WebP files start with "RIFF....WEBP".
      if (!Buffer.isBuffer(body) || body.length < 12 || body.toString("ascii", 0, 4) !== "RIFF" || body.toString("ascii", 8, 12) !== "WEBP") {
        return res.status(400).json({ error: "That file could not be read as a photo. Try a JPG or PNG photo." });
      }
      const file = `site/${crypto.randomUUID()}.webp`;
      try {
        await storage.put({ key: file, body, contentType: "image/webp" });
      } catch {
        return res.status(503).json({ error: "Photo storage is not available right now. Try again later." });
      }
      const result = await siteText.saveChanges(req.user.user_id, { [`img:${key}`]: file });
      if (!result.ok) return res.status(400).json({ error: result.error });
      res.json({ ok: true, url: `/site-images/${file.slice(5)}` });
    }
  );

  return router;
}

// Public: serves uploaded site photos. Only files named like site/<uuid>.webp, never field photos.
function createSiteImageRouter({ storage }) {
  const router = express.Router();
  router.get("/:file", async (req, res, next) => {
    const m = /^([0-9a-f-]{36})\.webp$/.exec(req.params.file);
    if (!m) return next();
    try {
      const obj = await storage.get({ key: `site/${m[1]}.webp` });
      if (!obj) return next();
      res.set("Content-Type", "image/webp");
      res.set("Cache-Control", "public, max-age=2592000, immutable"); // each upload gets a new name
      res.send(obj.body);
    } catch (err) {
      next(err);
    }
  });
  return router;
}

module.exports = { siteTextLocals, createSiteEditorRouter, createSiteImageRouter };
