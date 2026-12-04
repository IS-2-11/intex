// The public inquiry form (C-01): GET /inquire shows it, POST /inquire saves it, GET /inquire/thanks
// confirms. Spam defences, in the order they run on a POST:
//   1. rate limit (5 saved inquiries per visitor address per hour -> 429)
//   2. CSRF token (signed cookie + hidden field)
//   3. validation (server-side, re-shows the form with the visitor's answers kept)
//   4. honeypot field, minimum fill time and link count -> saved with is_spam = true (not dropped,
//      so staff can still look at false positives)
"use strict";

const express = require("express");
const { createCsrf } = require("../middleware/csrf");
const { getFormLookups, saveInquiry } = require("../services/inquiries");
const { findBoardProject } = require("../services/projectBoard");
const { liveInquiryForm, readCustomAnswers, inquiryFormView, formKey, formPath } = require("../services/inquiryForm");
const { validateInquiry, cleanSourcePage, looksLikeSpam, findTypeBySlug, typeSlug } = require("../validation/inquiry");

function createInquiryRouter({ db, config, csrf, limiter, now = () => Date.now(), mailer = null, triage = null }) {
  const router = express.Router();
  const publicFormRoutes = ["/", "/forms/:slug"];
  // Keep separate forms in separate cookie namespaces so a second tab doesn't expire the first.
  const csrfForForm = (slug) => slug ? createCsrf({
    secret: config.sessionSecret, secure: config.isProduction, now,
    cookieName: `srca_form_${slug}`, cookiePath: formPath(slug),
  }) : csrf;

  // Values shown in a blank form (first visit), including a type pre-selected from ?type=.
  const emptyValues = (extra = {}) => ({
    inquiryTypeId: null, firstName: "", lastName: "", email: "", phone: "", individual: false, organization: "",
    jobTitle: "", countryId: null, stateRegion: "", pillarIds: [], supportTypeIds: [], givingRangeId: null,
    universityProgram: "", message: "", newsletter: false, consent: false, from: "", customValues: {}, ...extra,
  });

  async function renderForm(res, { status = 200, values, errors = {}, csrfToken, formError = null }) {
    const lookups = await getFormLookups(db);
    lookups.inquiryTypes = lookups.inquiryTypes.map((t) => ({ ...t, slug: typeSlug(t.name) }));
    // The form contains a one-time token, so the page must never be stored by browsers or proxies.
    res.set("Cache-Control", "no-store");
    res.status(status).render("public/inquire", {
      title: res.locals.inquiryForm.title || "Contact us",
      description: "Contact Solomon Rise & Care Association about donating, partnering or volunteering.",
      pageClass: "page-inquire",
      lookups, values, errors, inquiryCsrfToken: csrfToken, formError,
    });
  }

  router.get(publicFormRoutes, async (req, res, next) => {
    const slug = req.params.slug || "";
    if (slug && (!formKey(slug) || !res.locals.inquiryForm.title)) return next();
    const lookups = await getFormLookups(db);
    const type = findTypeBySlug(lookups.inquiryTypes.map((t) => ({ ...t })), req.query.type);
    // Source page: ?from= first, else the Referer header, else "direct". Only a plain path is kept.
    const project = type && typeSlug(type.name) === "university"
      ? await findBoardProject(db, req.query.project)
      : null;
    const from = slug ? formPath(slug) : project ? "/project-board" :
      cleanSourcePage(req.query.from, req.get("host")) || cleanSourcePage(req.get("referer"), req.get("host")) || "";
    const message = project ? `I'm interested in "${project.title}".\n\n` : "";
    // A fresh token (and so a fresh "form opened at" time) on every visit.
    const csrfToken = csrfForForm(slug).issue(res);
    await renderForm(res, { values: emptyValues({ inquiryTypeId: type ? type.id : null, from, message }), csrfToken });
  });

  router.post(publicFormRoutes, async (req, res, next) => {
    const slug = req.params.slug || "";
    if (!formKey(slug)) return next();
    const ip = req.ip; // trust proxy is configured in app.js, so this is the real visitor address
    if (limiter.isLimited(ip)) {
      res.set("Retry-After", "3600");
      return res.status(429).render("errors/429", { title: "Too many messages", pageClass: "page-error" });
    }

    const formCsrf = csrfForForm(slug);
    const checked = formCsrf.verifySubmission(req);
    if (!checked.ok) {
      return res.status(403).render("errors/form-expired", { title: "Form could not be verified", pageClass: "page-error" });
    }

    const [lookups, form] = await Promise.all([getFormLookups(db), liveInquiryForm(db, slug)]);
    if (slug && !form.title) return next();
    res.locals.inquiryForm = inquiryFormView(form);
    res.locals.inquiryFormAction = formPath(slug);
    const body = { ...req.body };
    for (const hidden of form.hidden) delete body[hidden];
    const result = validateInquiry(body, lookups);
    const custom = readCustomAnswers(form, body);
    const errors = { ...result.errors, ...custom.errors };
    const from = slug ? formPath(slug) : cleanSourcePage(body.from, req.get("host")) || "";
    const values = { ...emptyValues(), ...result.values, from, customValues: custom.values };

    // Form open for over 2 hours: ask them to send again, with a new token and their answers kept.
    if (checked.expired) {
      return renderForm(res, { status: 400, values, csrfToken: formCsrf.issue(res), formError: "That form was open for a long time, so we need you to send it again. Your answers are still here." });
    }
    if (Object.keys(errors).length) {
      // Keep the SAME token: a new one would restart the "minimum fill time" clock and could make a
      // quick, honest correction look like a bot.
      return renderForm(res, { status: 422, values, errors, csrfToken: checked.value });
    }

    const isSpam = looksLikeSpam({
      honeypot: req.body.hp_website,
      fillMs: now() - checked.issuedAt,
      message: [values.message, ...custom.answers.map((q) => q.answer)].join("\n"),
      minFillMs: config.inquiryMinFillMs,
    });

    let saved;
    try {
      saved = await saveInquiry(db, { values, typeName: result.type.name, sourcePage: from || "direct", isSpam, mailer, customAnswers: custom.answers });
    } catch (err) {
      // Log the error type only (a message can contain the visitor's data), and keep their answers.
      console.error(`Inquiry save failed: ${err?.code || err?.name}`);
      return renderForm(res, { status: 503, values, csrfToken: checked.value, formError: "We couldn't save your message just now. Nothing was lost on this page, so please try again in a minute." });
    }

    limiter.record(ip);
    // AI triage runs AFTER the save, in the background and wrapped so it can never throw into this
    // request: a Bedrock outage must not slow down or break the visitor's form. Inquiries already
    // flagged as spam by the form's own checks are skipped (no point paying to triage bots).
    if (triage && !isSpam) {
      try { triage.runInBackground(saved.inquiryId); } catch (err) { console.error(`Triage start failed: ${err?.name}`); }
    }
    if (mailer) mailer.kick(); // send queued email in the background; the visitor never waits for it
    // Post/Redirect/Get: a refresh on the thank-you page can't re-send the form. Spam looks identical
    // to a real submission so bots learn nothing.
    res.redirect(303, "/inquire/thanks");
  });

  router.get("/thanks", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.render("public/inquire-thanks", { title: "Thank you", description: "Your message has been received.", pageClass: "page-thanks" });
  });

  return router;
}

module.exports = { createInquiryRouter };
