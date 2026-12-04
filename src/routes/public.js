// Public (no login) pages: home, about, named contacts, Get Involved paths, stories, the impact map
// (W-09), Our businesses (W-05), privacy, and accessibility.
"use strict";

const express = require("express");
const { createRecordPhotos } = require("../services/recordPhotos");
const { getPublicMetrics } = require("../services/metrics");
const { listBoardProjects } = require("../services/projectBoard");
const { getFinancialReport } = require("../services/financialReports");
const { getImpactPlaces, summarizePlaces, getBusinessesWithProgress, getBusinessBySlug } = require("../services/publicImpact");
const { getFormLookups } = require("../services/inquiries");
const { typeSlug } = require("../validation/inquiry");

// Content for the three Get Involved paths. Kept in code (not the DB) because it rarely changes;
// `type` matches an inquiry_type so the inquiry form can pre-select it.
const PATHS = [
  {
    slug: "donors",
    type: "donor",
    label: "Donors",
    blurb: "Fund programs, follow impact, and stay connected.",
    cta: "Explore donor partnership",
    formCta: "Become a donor",
    intro: "Partner with us to create lasting change in the Solomon Islands.",
    points: [
      { title: "Fund programs", text: "Support education, basic needs, and jobs." },
      { title: "See impact", text: "Track progress and community results once field reports are reviewed." },
      { title: "Stay connected", text: "Receive updates and stories from the field." },
    ],
  },
  {
    slug: "universities",
    type: "university",
    label: "Universities",
    blurb: "Connect students and faculty with community-led work.",
    cta: "Explore university partnership",
    formCta: "Start a university partnership",
    intro: "Explore learning, research, and service partnerships with Solomon Rise.",
    points: [
      { title: "Build a partnership", text: "Work with local communities on practical shared priorities." },
      { title: "Student projects", text: "Connect classes and student teams with real community needs." },
      { title: "Stay connected", text: "Hear how the work is going and where help is needed." },
    ],
  },
  {
    slug: "businesses",
    type: "business",
    label: "Businesses",
    blurb: "Contribute skills and resources to lasting local outcomes.",
    cta: "Explore business partnership",
    formCta: "Start a business partnership",
    intro: "Build community impact through responsible business partnerships.",
    points: [
      { title: "Build a partnership", text: "Work with local communities on practical shared priorities." },
      { title: "Share expertise", text: "Offer mentoring, skills or in-kind support." },
      { title: "Stay connected", text: "Receive updates and stories from the field." },
    ],
  },
];

// The three SR&C pillars that have a public stories page (/stories/:slug).
const STORY_PILLARS = [
  {
    slug: "education",
    label: "Education",
    description: "Stories about learning, skills, and opportunity in Solomon Islands communities.",
  },
  {
    slug: "basic-needs",
    label: "Basic needs",
    description: "Stories about community priorities such as clean water, sanitation, and shelter.",
  },
  {
    slug: "jobs",
    label: "Jobs",
    description: "Stories about local livelihoods, practical skills, and small businesses.",
  },
];

// Factory: app.js passes in the Knex database connection, which keeps the router easy to test.
// `csrf` is the inquiry form's token issuer, so the Contact page can show the form itself.
function createPublicRouter({ db, csrf = null, now = () => Date.now() }) {
  const router = express.Router();
  // Photos staff uploaded for a story or business (Records & lists); one small query per page.
  const recordPhotos = createRecordPhotos({ db });

  // Editable page text from the CMS. Only PUBLISHED versions are ever shown to the public.
  const publishedPage = (slug) =>
    db("page").where({ slug, status: "published" }).first("slug", "title", "body", "published_at");

  // Home: impact numbers and the home intro run in parallel (Promise.all) to keep the page fast.
  router.get("/", async (req, res) => {
    // The home page also shows the impact map (markers only; the full list lives on /impact).
    const [metrics, publishedHome, places] = await Promise.all([
      getPublicMetrics(db),
      publishedPage("home"),
      getImpactPlaces(db),
    ]);
    res.render("public/home", {
      title: "Solomon Rise & Care Association",
      description: "Solomon Rise & Care Association works with Solomon Islands communities on education, basic needs and jobs.",
      pageClass: "page-home",
      metrics,
      publishedHome,
      places,
    });
  });

  // About: CMS text, leadership/board profiles (leadership first) and public partner organizations.
  router.get("/about", async (req, res) => {
    const [publishedAbout, teamMembers, partners] = await Promise.all([
      publishedPage("about"),
      db("team_member")
        .whereIn("member_group", ["board", "leadership"])
        .orderByRaw("CASE member_group WHEN 'leadership' THEN 1 WHEN 'board' THEN 2 ELSE 3 END")
        .orderBy("sort_order")
        .orderBy("member_id")
        .select("first_name", "last_name", "role_title", "member_group", "bio", "photo_path"),
      db("organization").where({ is_public_partner: true }).orderBy("org_name").pluck("org_name"),
    ]);
    res.render("public/about", {
      title: "About us",
      description: "About Solomon Rise & Care Association: our mission, leadership, and approach.",
      pageClass: "page-about",
      publishedAbout,
      teamMembers,
      partners,
    });
  });

  // Contact: the inquiry form first, then the team members that staff flagged as public contacts.
  // The form posts to /inquire (src/routes/inquiry.js), which does all the checking and saving.
  router.get("/contact", async (req, res) => {
    const [contacts, lookups] = await Promise.all([
      db("team_member")
        .where({ is_public_contact: true })
        .orderBy("sort_order")
        .orderBy("member_id")
        .select("first_name", "last_name", "role_title", "contact_topics", "public_email", "photo_path"),
      csrf ? getFormLookups(db) : null,
    ]);
    let form = null;
    if (lookups) {
      lookups.inquiryTypes = lookups.inquiryTypes.map((t) => ({ ...t, slug: typeSlug(t.name) }));
      form = {
        lookups,
        errors: {},
        formError: null,
        inquiryCsrfToken: csrf.issue(res), // fresh token (and "form opened at" time) on every visit
        values: {
          inquiryTypeId: null, firstName: "", lastName: "", email: "", phone: "", individual: false, organization: "",
          jobTitle: "", countryId: null, stateRegion: "", pillarIds: [], supportTypeIds: [], givingRangeId: null,
          universityProgram: "", message: "", newsletter: false, consent: false, from: "/contact",
        },
      };
      res.set("Cache-Control", "no-store"); // the page now carries a one-time form token
    }
    res.render("public/contact", {
      title: "Contact us",
      description: "Send Solomon Rise & Care Association an inquiry, or reach a named contact.",
      pageClass: "page-contact",
      contacts,
      form,
    });
  });

  router.get(["/financial-reports", "/accountability"], async (req, res) => {
    const report = await getFinancialReport(db, req.query.year, new Date(now()));
    res.set("Cache-Control", "no-store");
    res.render("public/financial-reports", {
      title: "Yearly financial reports",
      description: "Browse year-by-year spending, annual reports, and governance documents from Solomon Rise & Care Association.",
      pageClass: "page-financial-reports",
      report,
    });
  });

  router.get("/project-board", async (req, res) => {
    const projects = await listBoardProjects(db);

    res.render("public/project-board", {
      title: "University Project Board",
      description: "Browse ongoing and upcoming Solomon Rise projects and express interest as a university student or team.",
      pageClass: "page-project-board",
      projects,
    });
  });

  // Overview of all three partner paths (path: null).
  router.get("/get-involved", (req, res) => {
    res.render("public/get-involved", {
      title: "Get involved",
      description: "Ways to partner with Solomon Rise as a donor, university or business.",
      pageClass: "page-involved",
      heading: "Get involved",
      intro: "Choose the path that fits you or your organization.",
      path: null,
      paths: PATHS,
    });
  });

  // One partner path; unknown slugs fall through (next()) to the 404 handler.
  router.get("/get-involved/:slug", (req, res, next) => {
    const path = PATHS.find((p) => p.slug === req.params.slug);
    if (!path) return next();
    res.render("public/get-involved", {
      title: path.label,
      description: path.intro,
      pageClass: "page-involved",
      heading: path.label,
      intro: path.intro,
      path,
      paths: PATHS,
    });
  });

  // Stories for one pillar. A story is public only if it is published, not withdrawn, its field entry (if
  // any) was approved, it has at least one consent, and NONE of its consents has been withdrawn (the
  // whereExists / whereNotExists subqueries below). 12-04: the pillar is the story's own pillar_id; an
  // older story still linked to a program also needs that program to be published.
  router.get("/stories/:slug", async (req, res, next) => {
    const pillar = STORY_PILLARS.find((item) => item.slug === req.params.slug);
    if (!pillar) return next();

    const stories = await db("story as s")
      .leftJoin("program as pr", "pr.program_id", "s.program_id")
      .join("pillar as p", "p.pillar_id", db.raw("coalesce(s.pillar_id, pr.pillar_id)"))
      .leftJoin("field_entry as fe", "fe.entry_id", "s.entry_id")
      .leftJoin("review_status as rs", "rs.review_status_id", "fe.review_status_id")
      .where({ "s.status": "published", "p.slug": pillar.slug })
      .where((query) => query.whereNull("s.program_id").orWhere("pr.is_published", true))
      .whereNull("s.withdrawn_at")
      .where((query) => query.whereNull("s.entry_id").orWhereRaw("lower(rs.status_name) = 'approved'"))
      .whereExists(function () {
        this.select(db.raw("1"))
          .from("story_consent as sc")
          .join("consent as c", "c.consent_id", "sc.consent_id")
          .whereColumn("sc.story_id", "s.story_id")
          .whereNull("c.withdrawn_at");
      })
      .whereNotExists(function () {
        this.select(db.raw("1"))
          .from("story_consent as sc")
          .join("consent as c", "c.consent_id", "sc.consent_id")
          .whereRaw("sc.story_id = s.story_id")
          .whereNotNull("c.withdrawn_at");
      })
      .orderBy("s.published_at", "desc")
      .select("s.story_id", "s.story_title", "s.body", "s.published_at", "s.entry_id", "pr.program_name");

    // Photos picked for the story from field reports (story_photo, 12-04), again only those the
    // photo_publishable view allows; served through /photos/:id like every field photo.
    const picked = stories.length
      ? await db("story_photo as sp")
          .join("photo as ph", "ph.photo_id", "sp.photo_id")
          .join("photo_publishable as pp", "pp.photo_id", "ph.photo_id")
          .whereIn("sp.story_id", stories.map((st) => st.story_id))
          .where("pp.is_publishable", true)
          .orderBy("ph.taken_at", "desc")
          .select("sp.story_id", "ph.photo_id", "ph.alt_text", "ph.caption", "ph.width_px", "ph.height_px")
      : [];
    // Older stories can show one photo from their (approved) field entry, with the same rule.
    const entryIds = stories.map((st) => st.entry_id).filter(Boolean);
    const photos = entryIds.length
      ? await db("photo as ph")
          .join("photo_publishable as pp", "pp.photo_id", "ph.photo_id")
          .whereIn("ph.entry_id", entryIds)
          .where("pp.is_publishable", true)
          .orderBy("ph.taken_at", "desc")
          .select("ph.photo_id", "ph.entry_id", "ph.alt_text", "ph.caption")
      : [];
    // A photo staff uploaded for the story itself comes first (they chose it for this story); the
    // field-entry photo is the fallback. Both are only shown because the story passed the consent checks above.
    const uploaded = stories.length ? await recordPhotos.all() : {};
    for (const st of stories) {
      const own = uploaded[`story:${st.story_id}`];
      const list = [];
      if (own) list.push({ src: own.url, alt: own.alt, caption: "", width: own.width, height: own.height });
      for (const p of picked.filter((x) => x.story_id === st.story_id)) {
        list.push({ src: `/photos/${p.photo_id}`, alt: p.alt_text || "", caption: p.caption || "", width: 640, height: 427 });
      }
      const ph = photos.find((p) => p.entry_id === st.entry_id);
      if (!list.length && ph) list.push({ src: `/photos/${ph.photo_id}`, alt: ph.alt_text || "", caption: ph.caption || "", width: 640, height: 427 });
      st.photo = list[0] || null;
      st.morePhotos = list.slice(1);
    }

    res.render("public/stories", {
      title: `${pillar.label} stories`,
      description: pillar.description,
      pageClass: "page-stories",
      pillar,
      stories,
    });
  });

  // W-09 impact map. The page is a plain, accessible list of places (works with no JavaScript);
  // public/js/impact-map.js then draws the same list as Leaflet markers. All privacy filtering
  // (approved only, published programs, rounded locations, consent-checked photos) is in
  // src/services/publicImpact.js.
  router.get("/impact", async (req, res) => {
    const places = await getImpactPlaces(db);
    res.render("public/impact", {
      title: "Impact map",
      description: "Where Solomon Rise & Care Association's reviewed field work is happening across the Solomon Islands.",
      pageClass: "page-impact",
      places,
      summary: summarizePlaces(places),
    });
  });

  // W-05 Our businesses: every published social business with its latest approved numbers.
  router.get("/businesses", async (req, res) => {
    const [businesses, uploaded] = await Promise.all([getBusinessesWithProgress(db), recordPhotos.all()]);
    // Each card shows the business photo staff uploaded, if any (null keeps the current look).
    for (const b of businesses) b.photo = uploaded[`business:${b.program_id}`] || null;
    res.render("public/businesses", {
      title: "Our businesses",
      description: "Local businesses supported by Solomon Rise & Care Association and their progress toward paying their own costs.",
      pageClass: "page-businesses",
      businesses,
    });
  });

  // One business profile. Only lowercase slugs are looked up; anything else is a 404.
  router.get("/businesses/:slug", async (req, res, next) => {
    if (!/^[a-z0-9-]{1,90}$/.test(req.params.slug)) return next();
    const business = await getBusinessBySlug(db, req.params.slug);
    if (!business) return next();
    business.photo = await recordPhotos.get("business", business.program_id); // null: no photo, current look
    res.render("public/business", {
      title: business.program_name,
      description: business.publicDescription.slice(0, 160),
      pageClass: "page-businesses",
      business,
    });
  });

  // Static legal/accessibility pages.
  router.get("/privacy", (req, res) => {
    res.render("public/privacy", {
      title: "Privacy policy (draft)",
      description: "What personal information the Solomon Rise website collects, why, and your choices.",
      pageClass: "page-privacy",
    });
  });

  router.get("/accessibility", (req, res) => {
    res.render("public/accessibility", {
      title: "Accessibility statement",
      description: "How Solomon Rise & Care Association works toward WCAG 2.2 AA accessibility and low-bandwidth access.",
      pageClass: "page-accessibility",
    });
  });

  return router;
}

module.exports = { createPublicRouter, PATHS };
