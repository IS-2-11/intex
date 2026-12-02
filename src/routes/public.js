// Public (no login) pages: home, about, the Get Involved paths, and the privacy policy. They are
// plain pages. Anything that needs the database lives in its own route file.
"use strict";

const express = require("express");

// Content for the three Get Involved paths. Wording follows the team's approved design; the
// "type" value pre-selects the inquiry type on the form (decision: no payments on the site).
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

const router = express.Router();

router.get("/", (req, res) => {
  res.render("public/home", {
    title: "Empowering Solomon Islands communities",
    description: "Solomon Rise & Care Association works with Solomon Islands communities on education, basic needs and jobs.",
    pageClass: "page-home",
  });
});

router.get("/about", (req, res) => {
  res.render("public/about", {
    title: "About us",
    description: "About Solomon Rise & Care Association: our mission and approach.",
    pageClass: "page-about",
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
  if (!path) return next(); // unknown path -> normal 404 page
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

module.exports = router;
