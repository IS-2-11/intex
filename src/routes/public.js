// Public (no login) pages: home, about, named contacts, Get Involved paths, privacy, and accessibility.
"use strict";

const express = require("express");
const { getPublicMetrics } = require("../services/metrics");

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

function createPublicRouter({ db }) {
  const router = express.Router();

  const publishedPage = (slug) =>
    db("page").where({ slug, status: "published" }).first("slug", "title", "body", "published_at");

  router.get("/", async (req, res) => {
    const [metrics, publishedHome] = await Promise.all([
      getPublicMetrics(db),
      publishedPage("home"),
    ]);
    res.render("public/home", {
      title: "Empowering Solomon Islands communities",
      description: "Solomon Rise & Care Association works with Solomon Islands communities on education, basic needs and jobs.",
      pageClass: "page-home",
      metrics,
      publishedHome,
    });
  });

  router.get("/about", async (req, res) => {
    const [publishedAbout, teamMembers, partners] = await Promise.all([
      publishedPage("about"),
      db("team_member")
        .whereIn("member_group", ["board", "leadership"])
        .orderByRaw("CASE member_group WHEN 'leadership' THEN 1 WHEN 'board' THEN 2 ELSE 3 END")
        .orderBy("sort_order")
        .orderBy("member_id")
        .select("first_name", "last_name", "role_title", "member_group", "bio"),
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

  router.get("/contact", async (req, res) => {
    const contacts = await db("team_member")
      .where({ is_public_contact: true })
      .orderBy("sort_order")
      .orderBy("member_id")
      .select("first_name", "last_name", "role_title", "contact_topics", "public_email", "photo_path");
    res.render("public/contact", {
      title: "Contact us",
      description: "Named Solomon Rise & Care Association contacts and our online inquiry form.",
      pageClass: "page-contact",
      contacts,
    });
  });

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
