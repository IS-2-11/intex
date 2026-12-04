// W-09 (public impact map) and W-05 (Our businesses profiles).
//
// Both pages are PUBLIC, so every query here follows the same privacy rules as the home numbers
// (metrics.js) and the stories pages:
//   * only field entries whose review_status is "Approved" (nothing reaches the public unreviewed),
//   * only programs staff have marked is_published,
//   * never the worker's note, the reviewer's note, who recorded the entry, or any consent names
//     (notes are free text and can contain names or household details),
//   * entries are grouped into one marker per program, placed at their average location ROUNDED to
//     2 decimals (about 1 km), so a marker can never point at one family's home (PLAN.md W-09:
//     "never exact homes of minors"),
//   * a photo is offered only if the photo_publishable view says yes (approved entry, uploaded, not
//     withdrawn, consent on file and not withdrawn). Photos that show a minor are left off the map
//     entirely, even with guardian consent, because a child's photo next to a location is the one
//     combination we never want to publish. The photo itself is still served through /photos/:id,
//     which re-checks consent on every request, so a withdrawal takes effect immediately.
"use strict";

// 2 decimal places of latitude/longitude is roughly 1.1 km in the Solomon Islands.
const MAP_PRECISION = 2;

const APPROVED = "lower(rs.status_name) = 'approved'";

function roundCoord(value) {
  const factor = 10 ** MAP_PRECISION;
  return Math.round(Number(value) * factor) / factor;
}

// "Coconut Oil Co-op (demo)" -> "coconut-oil-co-op-demo". Used for /businesses/:slug.
function slugify(text) {
  return String(text)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "business";
}

// ---------------------------------------------------------------------------------------------
// Impact map
// ---------------------------------------------------------------------------------------------

// Returns one "place" per published program with approved entries, newest activity first:
// { key, programName, programType, pillarName, pillarSlug, placeLabel, lat, lng, entries,
//   peopleServed, firstDate, lastDate, photo: { id, alt } | null }
async function getImpactPlaces(db) {
  const entries = await db("field_entry as fe")
    .join("review_status as rs", "rs.review_status_id", "fe.review_status_id")
    .join("program as pr", "pr.program_id", "fe.program_id")
    .join("pillar as p", "p.pillar_id", "pr.pillar_id")
    .join("province as pv", "pv.province_id", "pr.province_id")
    .whereRaw(APPROVED)
    .where("pr.is_published", true)
    .select(
      "fe.entry_id",
      "fe.entry_date",
      "fe.place_name",
      "pr.program_id",
      "pr.program_name",
      "pr.program_type",
      "pr.location_name",
      "pv.province_name",
      "p.pillar_name",
      "p.slug as pillar_slug",
      // An entry saved without GPS (location_source = 'program') is shown at its program's public
      // location instead.
      db.raw("COALESCE(fe.latitude, pr.latitude) AS lat"),
      db.raw("COALESCE(fe.longitude, pr.longitude) AS lng")
    )
    .orderBy("fe.entry_date", "desc")
    .orderBy("fe.entry_id", "desc");

  if (!entries.length) return [];
  const entryIds = entries.map((e) => e.entry_id);

  const [metricRows, photoRows] = await Promise.all([
    db("entry_metric as em")
      .join("metric_type as mt", "mt.metric_type_id", "em.metric_type_id")
      .whereIn("em.entry_id", entryIds)
      .where("mt.metric_name", "people_served")
      .select("em.entry_id", "em.metric_value"),
    db("photo as ph")
      .join("photo_publishable as pp", "pp.photo_id", "ph.photo_id")
      .whereIn("ph.entry_id", entryIds)
      .where("pp.is_publishable", true)
      .where("ph.shows_minor", false)
      .orderBy("ph.taken_at", "desc")
      .select("ph.photo_id", "ph.entry_id", "ph.alt_text"),
  ]);

  const peopleByEntry = new Map(metricRows.map((r) => [r.entry_id, Number(r.metric_value)]));
  const photoByEntry = new Map();
  for (const ph of photoRows) if (!photoByEntry.has(ph.entry_id)) photoByEntry.set(ph.entry_id, ph);

  // Group in JS, ONE place per program (entries arrive newest first, so the first entry seen sets
  // the label and photo). The marker sits at the average of the program's entry locations, rounded
  // to ~1 km; rounding each entry separately split one village into two neighbouring markers.
  const places = new Map();
  for (const e of entries) {
    let place = places.get(e.program_id);
    if (!place) {
      place = {
        key: String(e.program_id),
        programName: e.program_name,
        programType: e.program_type,
        pillarName: e.pillar_name,
        pillarSlug: e.pillar_slug,
        // Readable place: the reverse-geocoded name (P-06, e.g. "near Auki, Malaita") when we have
        // one, otherwise the program's own public location and province.
        placeLabel: null,
        fallbackLabel: `${e.location_name}, ${e.province_name}`,
        latSum: 0,
        lngSum: 0,
        entries: 0,
        peopleServed: 0,
        firstDate: e.entry_date,
        lastDate: e.entry_date,
        photo: null,
      };
      places.set(e.program_id, place);
    }
    place.entries += 1;
    place.latSum += Number(e.lat);
    place.lngSum += Number(e.lng);
    place.peopleServed += peopleByEntry.get(e.entry_id) || 0;
    place.firstDate = e.entry_date; // ascending as we walk back in time
    if (!place.placeLabel && e.place_name) place.placeLabel = e.place_name;
    const ph = photoByEntry.get(e.entry_id);
    if (!place.photo && ph) {
      place.photo = { id: ph.photo_id, alt: ph.alt_text || `Photo from ${e.program_name}` };
    }
  }

  // Fall back to the program location for places that never got a geocoded name.
  // Only rounded coordinates ever leave this function (the sums are dropped here).
  return [...places.values()].map(({ fallbackLabel, latSum, lngSum, ...place }) => ({
    ...place,
    lat: roundCoord(latSum / place.entries),
    lng: roundCoord(lngSum / place.entries),
    placeLabel: place.placeLabel || fallbackLabel,
  }));
}

// Small summary for the top of the map page.
function summarizePlaces(places) {
  let entries = 0;
  let peopleServed = 0;
  let asOf = null;
  for (const p of places) {
    entries += p.entries;
    peopleServed += p.peopleServed;
    if (!asOf || new Date(p.lastDate) > new Date(asOf)) asOf = p.lastDate;
  }
  return { places: places.length, entries, peopleServed, asOf };
}

// ---------------------------------------------------------------------------------------------
// Our businesses
// ---------------------------------------------------------------------------------------------

// Published businesses with a unique slug. Ordered by program_id so a duplicate name always gets
// the same "-<id>" suffix.
// Business logos are static files named after the business's slug: public/assets/businesses/<slug>.svg
// (or .webp/.png). The folder is read once; a business without a file gets a monogram instead.
const path = require("node:path");
const fs = require("node:fs");
const LOGO_DIR = path.join(__dirname, "..", "..", "public", "assets", "businesses");
let logoFiles = null;
function businessLogo(slug) {
  if (!logoFiles) {
    try { logoFiles = fs.readdirSync(LOGO_DIR); } catch { logoFiles = []; }
  }
  const file = ["svg", "webp", "png"].map((ext) => `${slug}.${ext}`).find((f) => logoFiles.includes(f));
  return file ? `/assets/businesses/${file}` : null;
}

// Splits a business description into what the public pages show. Staff write it as plain text:
//   an optional "[Sample]" / "[Demo]" marker, a one-line tagline, a blank line, the story
//   paragraphs, and an optional last paragraph "Products: a, b, c".
// A description that is one paragraph has no tagline; it is shown as the summary.
function describeBusiness(description) {
  let text = String(description || "").trim();
  const sample = /^\[(sample|demo)\]\s*/i.test(text);
  text = text.replace(/^\[(sample|demo)\]\s*/i, "");
  const paragraphs = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  let products = [];
  if (paragraphs.length && /^products:/i.test(paragraphs[paragraphs.length - 1])) {
    products = paragraphs.pop().replace(/^products:\s*/i, "").replace(/\.$/, "").split(/,\s*/).filter(Boolean);
  }
  const tagline = paragraphs.length > 1 ? paragraphs.shift() : null;
  return { isSample: sample, tagline, summary: paragraphs[0] || "", paragraphs, products, publicDescription: [tagline, ...paragraphs].filter(Boolean).join(" ") };
}

async function listPublishedBusinesses(db) {
  const rows = await db("program as pr")
    .join("pillar as p", "p.pillar_id", "pr.pillar_id")
    .join("province as pv", "pv.province_id", "pr.province_id")
    .where({ "pr.program_type": "business", "pr.is_published": true })
    .orderBy("pr.program_id")
    .select(
      "pr.program_id",
      "pr.program_name",
      "pr.description",
      "pr.location_name",
      "pv.province_name",
      "pr.start_date",
      "pr.program_status",
      "pr.monthly_cost_target",
      "p.pillar_name",
      "p.slug as pillar_slug",
      "p.goals as pillar_goals"
    );
  const used = new Set();
  return rows.map((r) => {
    let slug = slugify(r.program_name);
    if (used.has(slug)) slug = `${slug}-${r.program_id}`;
    used.add(slug);
    return { ...r, slug, ...describeBusiness(r.description), logo: businessLogo(slug) };
  });
}

// Approved business-metric reports for the given programs, newest first, one object per entry:
// { programId, entryId, date, metrics: { employees, hours_worked, monthly_revenue, monthly_costs } }
async function getBusinessReports(db, programIds) {
  if (!programIds.length) return [];
  const rows = await db("entry_metric as em")
    .join("field_entry as fe", "fe.entry_id", "em.entry_id")
    .join("review_status as rs", "rs.review_status_id", "fe.review_status_id")
    .join("metric_type as mt", "mt.metric_type_id", "em.metric_type_id")
    .whereRaw(APPROVED)
    .whereIn("fe.program_id", programIds)
    .whereIn("mt.metric_name", ["employees", "hours_worked", "monthly_revenue", "monthly_costs"])
    .orderBy("fe.entry_date", "desc")
    .orderBy("fe.entry_id", "desc")
    .select("fe.program_id", "fe.entry_id", "fe.entry_date", "mt.metric_name", "em.metric_value");

  const reports = new Map();
  for (const r of rows) {
    if (!reports.has(r.entry_id)) {
      reports.set(r.entry_id, { programId: r.program_id, entryId: r.entry_id, date: r.entry_date, metrics: {} });
    }
    reports.get(r.entry_id).metrics[r.metric_name] = Number(r.metric_value);
  }
  return [...reports.values()];
}

// Latest known value of each metric (from the newest approved report that has it), plus progress
// toward self-sustaining: latest monthly revenue vs. the monthly cost target (the breakeven point).
// When staff have not set a target, the latest reported monthly costs are used instead.
function buildProgress(business, reports) {
  const latest = {};
  let asOf = null;
  for (const rep of reports) {
    if (!asOf) asOf = rep.date;
    for (const [name, value] of Object.entries(rep.metrics)) {
      if (!(name in latest)) latest[name] = value;
    }
  }
  const target = business.monthly_cost_target != null
    ? Number(business.monthly_cost_target)
    : latest.monthly_costs ?? null;
  const revenue = latest.monthly_revenue ?? null;
  const percent = target && revenue != null ? Math.round((revenue / target) * 100) : null;

  // Pillar goal: "Businesses that pay their own costs within 3 years" of starting.
  let goalDate = null;
  if (business.start_date) {
    goalDate = new Date(business.start_date);
    goalDate.setUTCFullYear(goalDate.getUTCFullYear() + 3);
  }

  return {
    employees: latest.employees ?? null,
    hoursWorked: latest.hours_worked ?? null,
    monthlyRevenue: revenue,
    monthlyCosts: latest.monthly_costs ?? null,
    breakeven: target,
    breakevenSource: business.monthly_cost_target != null ? "target" : (target != null ? "costs" : null),
    percent,
    barPercent: percent == null ? 0 : Math.max(0, Math.min(100, percent)),
    selfSustaining: percent != null && percent >= 100,
    goalDate,
    asOf,
    reportCount: reports.length,
  };
}

async function getBusinessesWithProgress(db) {
  const businesses = await listPublishedBusinesses(db);
  const reports = await getBusinessReports(db, businesses.map((b) => b.program_id));
  return businesses.map((b) => {
    const own = reports.filter((r) => r.programId === b.program_id);
    return { ...b, progress: buildProgress(b, own), reports: own };
  });
}

async function getBusinessBySlug(db, slug) {
  const all = await getBusinessesWithProgress(db);
  return all.find((b) => b.slug === slug) || null;
}

module.exports = {
  MAP_PRECISION,
  roundCoord,
  slugify,
  getImpactPlaces,
  summarizePlaces,
  listPublishedBusinesses,
  describeBusiness,
  getBusinessesWithProgress,
  getBusinessBySlug,
  buildProgress,
};
