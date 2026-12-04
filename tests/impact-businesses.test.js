"use strict";

// W-09 public impact map (/impact) and W-05 Our businesses (/businesses, /businesses/:slug).
// Checks the privacy rules in src/services/publicImpact.js: approved entries from published
// programs only, rounded locations, no notes, consent-checked photos only (no minors on the map),
// and business numbers taken only from approved reports.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const request = require("supertest");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp } = require("./helpers/app");
const { slugify, roundCoord, buildProgress } = require("../src/services/publicImpact");

let testDb;
let ctx;
const ids = {};

test.before(async () => {
  testDb = await startTestDatabase();
  ctx = makeTestApp(testDb.env, { bcryptCost: 4 });
  const db = ctx.db;

  const role = await db("role").where({ role_name: "field" }).first("role_id");
  const [u] = await db("staff_user").insert({
    email: "field-impact@example.test", first_name: "Fia", last_name: "Field",
    role_id: role.role_id, password_hash: "x", mfa_enabled: false,
  }).returning("user_id");
  const userId = u.user_id;

  const pillarId = async (slug) => (await db("pillar").where({ slug }).first("pillar_id")).pillar_id;
  const statusId = async (name) => (await db("review_status").where({ status_name: name }).first("review_status_id")).review_status_id;
  const typeId = async (name) => (await db("entry_type").where({ type_name: name }).first("entry_type_id")).entry_type_id;
  const metricId = async (name) => (await db("metric_type").where({ metric_name: name }).first("metric_type_id")).metric_type_id;
  const prov = await db("province").where({ province_name: "Malaita" }).first("province_id")
    || await db("province").first("province_id");

  const program = (fields) => db("program").insert({
    pillar_id: fields.pillar, province_id: prov.province_id, latitude: -8.77, longitude: 160.70,
    program_status: "active", ...fields.row,
  }).returning("program_id").then(([r]) => r.program_id);

  const basic = await pillarId("basic-needs");
  const jobs = await pillarId("jobs");
  const waterProject = await program({ pillar: basic, row: {
    program_name: "Auki Water Tanks", program_type: "project", description: "Rain tanks", location_name: "Auki", is_published: true,
  } });
  const hiddenProject = await program({ pillar: basic, row: {
    program_name: "Hidden Draft Project", program_type: "project", description: "Not public", location_name: "Hidden Bay", is_published: false,
  } });
  const bakery = await program({ pillar: jobs, row: {
    program_name: "Auki Bakery & Cafe", program_type: "business", description: "Bread for the market.",
    location_name: "Auki", is_published: true, start_date: "2025-06-01", monthly_cost_target: 10000,
  } });
  await program({ pillar: jobs, row: {
    program_name: "Secret Workshop", program_type: "business", description: "Unpublished business.",
    location_name: "Auki", is_published: false, monthly_cost_target: 5000,
  } });

  const [approved, pending, needsUpdate] = await Promise.all([statusId("Approved"), statusId("Pending"), statusId("Needs update")]);
  const [visit, businessType] = await Promise.all([typeId("Visit"), typeId("Business metrics")]);
  const metrics = {};
  for (const m of ["people_served", "employees", "hours_worked", "monthly_revenue", "monthly_costs"]) metrics[m] = await metricId(m);

  const entry = async ({ program: programId, status, type = visit, date, gps = true, lat = -8.774613, lng = 160.703827, place = null, note = null, values = {} }) => {
    const [row] = await db("field_entry").insert({
      client_uuid: crypto.randomUUID(), program_id: programId, entry_type_id: type, entry_date: date,
      ...(gps
        ? { location_source: "gps", latitude: lat, longitude: lng, gps_accuracy_m: 8, gps_captured_at: new Date() }
        : { location_source: "program", gps_error: "timeout" }),
      place_name: place, note, recorded_by_user_id: userId, review_status_id: status, device_created_at: new Date(),
    }).returning("entry_id");
    const rows = Object.entries(values).map(([name, v]) => ({ entry_id: row.entry_id, metric_type_id: metrics[name], metric_value: v }));
    if (rows.length) await db("entry_metric").insert(rows);
    return row.entry_id;
  };

  // Two approved visits ~200 m apart (same rounded place), one with a private note.
  ids.visit1 = await entry({ program: waterProject, status: approved, date: "2026-10-05", place: "near Auki, Malaita",
    note: "PRIVATE NOTE: Mary Tanaka household", values: { people_served: 12 } });
  ids.visit2 = await entry({ program: waterProject, status: approved, date: "2026-11-20", lat: -8.7731, lng: 160.7019, values: { people_served: 8 } });
  // A pending entry and an approved entry from an unpublished program must not appear.
  await entry({ program: waterProject, status: pending, date: "2026-11-25", lat: -9.5, lng: 160.1, place: "Pending Point", values: { people_served: 500 } });
  await entry({ program: hiddenProject, status: approved, date: "2026-11-01", place: "Hidden Bay Village" });

  // Business reports: two approved (older + newer), one pending and one needing an update (both ignored).
  await entry({ program: bakery, status: approved, type: businessType, date: "2026-09-30", gps: false,
    values: { employees: 3, hours_worked: 300, monthly_revenue: 4000, monthly_costs: 8000 } });
  await entry({ program: bakery, status: approved, type: businessType, date: "2026-10-31", gps: false,
    values: { employees: 5, hours_worked: 640, monthly_revenue: 6500, monthly_costs: 9000 } });
  await entry({ program: bakery, status: pending, type: businessType, date: "2026-11-30", gps: false,
    values: { employees: 99, monthly_revenue: 99999 } });
  await entry({ program: bakery, status: needsUpdate, type: businessType, date: "2026-11-29", gps: false,
    values: { employees: 77, monthly_revenue: 88888 } });

  // Photos on visit1: one with no people (publishable), one whose consent was withdrawn, one with a
  // minor + guardian consent (publishable by the view, but kept off the map on purpose).
  const photo = (extra) => db("photo").insert({
    file_path: `test/${crypto.randomUUID()}.webp`, entry_id: ids.visit1, photo_uuid: crypto.randomUUID(),
    bytes: 1000, width_px: 10, height_px: 10, upload_status: "uploaded", taken_at: new Date("2026-10-05T01:00:00Z"), ...extra,
  }).returning("photo_id").then(([r]) => r.photo_id);
  ids.tankPhoto = await photo({ shows_people: false, alt_text: "A new rain tank", taken_at: new Date("2026-10-05T00:00:00Z") });
  ids.withdrawnPhoto = await photo({ shows_people: true, taken_at: new Date("2026-10-05T02:00:00Z") });
  ids.minorPhoto = await photo({ shows_people: true, shows_minor: true, taken_at: new Date("2026-10-05T03:00:00Z") });
  const recorded = { consent_method: "verbal", recorded_by_user_id: userId };
  const [withdrawn, minor] = await db("consent").insert([
    { ...recorded, person_first: "Wendy", person_last: "Withdrawn", withdrawn_at: new Date(), withdrawn_by_user_id: userId },
    { ...recorded, person_first: "Kid", person_last: "Minor", is_minor: true, guardian_first: "Gina", guardian_last: "Guardian", guardian_relationship: "Mother" },
  ]).returning("consent_id");
  await db("photo_consent").insert([
    { photo_id: ids.withdrawnPhoto, consent_id: withdrawn.consent_id },
    { photo_id: ids.minorPhoto, consent_id: minor.consent_id },
  ]);
});

test.after(async () => {
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
});

test("helpers: slugify and coordinate rounding", () => {
  assert.equal(slugify("Auki Bakery & Cafe"), "auki-bakery-and-cafe");
  assert.equal(slugify("Coconut Oil Co-op (demo)"), "coconut-oil-co-op-demo");
  assert.equal(roundCoord(-8.774613), -8.77);
  assert.equal(roundCoord(160.703827), 160.7);
});

test("buildProgress compares latest revenue with the cost target, falling back to reported costs", () => {
  const reports = [
    { date: new Date("2026-10-31"), metrics: { monthly_revenue: 6500, employees: 5 } },
    { date: new Date("2026-09-30"), metrics: { monthly_revenue: 4000, monthly_costs: 8000, hours_worked: 300 } },
  ];
  const withTarget = buildProgress({ monthly_cost_target: "10000.00", start_date: new Date("2025-06-01") }, reports);
  assert.equal(withTarget.percent, 65);
  assert.equal(withTarget.employees, 5);
  assert.equal(withTarget.hoursWorked, 300); // newest report that HAS the metric
  assert.equal(withTarget.breakevenSource, "target");
  assert.equal(withTarget.goalDate.toISOString().slice(0, 10), "2028-06-01");

  const noTarget = buildProgress({ monthly_cost_target: null, start_date: null }, reports);
  assert.equal(noTarget.breakeven, 8000);
  assert.equal(noTarget.percent, 81);
  assert.equal(noTarget.breakevenSource, "costs");

  const over = buildProgress({ monthly_cost_target: 1000 }, reports);
  assert.equal(over.selfSustaining, true);
  assert.equal(over.barPercent, 100);

  const empty = buildProgress({ monthly_cost_target: 1000 }, []);
  assert.equal(empty.percent, null);
  assert.equal(empty.reportCount, 0);
});

test("impact map shows approved entries from published programs, grouped at rounded locations", async () => {
  const res = await request(ctx.app).get("/impact");
  assert.equal(res.status, 200);
  assert.equal((res.text.match(/<h1/g) || []).length, 1);
  assert.match(res.text, /Auki Water Tanks/);
  assert.match(res.text, /near Auki, Malaita/);
  // Both approved visits fall in the same ~1 km cell: one marker for the program, 2 reports, 20 people.
  assert.match(res.text, /data-lat="-8.77" data-lng="160.7"/);
  assert.match(res.text, /2 approved reports/);
  assert.match(res.text, /20 people served/);
  // Never the exact GPS, notes, pending entries or unpublished programs.
  assert.doesNotMatch(res.text, /8\.774613|160\.703827|8\.7731|160\.7019/);
  assert.doesNotMatch(res.text, /PRIVATE NOTE|Mary Tanaka/);
  assert.doesNotMatch(res.text, /Pending Point|500 people/);
  assert.doesNotMatch(res.text, /Hidden Bay|Hidden Draft Project/);
  // Business reports saved without GPS are shown at the business's own public location.
  assert.match(res.text, /Auki Bakery &amp; Cafe/);
  assert.match(res.text, /Auki, Malaita/);
});

test("impact map only offers consented photos and never a photo of a minor", async () => {
  const res = await request(ctx.app).get("/impact");
  assert.match(res.text, new RegExp(`src="/photos/${ids.tankPhoto}"`));
  assert.match(res.text, /alt="A new rain tank"/);
  assert.doesNotMatch(res.text, new RegExp(`/photos/${ids.withdrawnPhoto}"`));
  assert.doesNotMatch(res.text, new RegExp(`/photos/${ids.minorPhoto}"`));
});

test("impact page loads Leaflet from our own server and the CSP allows OpenStreetMap tiles", async () => {
  const res = await request(ctx.app).get("/impact");
  assert.match(res.text, /<script src="\/vendor\/leaflet-1\.9\.4\/leaflet\.js" defer><\/script>/);
  assert.match(res.text, /<script src="\/js\/impact-map\.js\?v=impact-1" defer><\/script>/);
  assert.match(res.headers["content-security-policy"], /img-src 'self' data: https:\/\/tile\.openstreetmap\.org/);
  assert.match(res.headers["content-security-policy"], /script-src 'self'(;|$)/);
  const js = await request(ctx.app).get("/vendor/leaflet-1.9.4/leaflet.js");
  assert.equal(js.status, 200);
  const home = await request(ctx.app).get("/");
  // The home page now shows the map too (markers only, with a link to the full page)...
  assert.match(home.text, /<div id="impact-map" class="impact-map home-map__map"/);
  assert.match(home.text, /href="\/impact">See more on the impact map/);
  // ...and the Our businesses dropdown lists each business page (not the overview, which is the tab itself).
  assert.match(home.text, /id="nav-businesses-menu"/);
  const about = await request(ctx.app).get("/about");
  assert.doesNotMatch(about.text, /leaflet/i); // other pages don't pay for the map
  assert.match(home.text, /href="\/impact"/);
  assert.match(home.text, /href="\/businesses"/);
});

test("Our businesses lists published businesses with numbers from approved reports only", async () => {
  const res = await request(ctx.app).get("/businesses");
  assert.equal(res.status, 200);
  assert.equal((res.text.match(/<h1/g) || []).length, 1);
  assert.match(res.text, /href="\/businesses\/auki-bakery-and-cafe"/);
  assert.match(res.text, /SBD 6,500/);
  assert.match(res.text, /<progress class="business-progress__bar" max="100" value="65"/);
  assert.match(res.text, /covers <strong>65%<\/strong> of its SBD 10,000 monthly cost target/);
  assert.match(res.text, /October 2026 report/);
  assert.doesNotMatch(res.text, /99,999|88,888|Secret Workshop/);
});

test("a business profile shows employees, hours, revenue, costs and its approved report history", async () => {
  const res = await request(ctx.app).get("/businesses/auki-bakery-and-cafe");
  assert.equal(res.status, 200);
  assert.equal((res.text.match(/<h1/g) || []).length, 1);
  assert.match(res.text, /Bread for the market\./);
  assert.match(res.text, /started June 2025/);
  assert.match(res.text, /<dt>People employed<\/dt><dd>5<\/dd>/);
  assert.match(res.text, /<dt>Hours worked a month<\/dt><dd>640<\/dd>/);
  assert.match(res.text, /<dt>Monthly costs<\/dt><dd>SBD 9,000<\/dd>/);
  assert.match(res.text, /September 2026/);
  assert.match(res.text, /Goal: by June 2028/);
  assert.doesNotMatch(res.text, /99,999|88,888|>99<|>77</);
});

test("unpublished, unknown and malformed business slugs are 404", async () => {
  assert.equal((await request(ctx.app).get("/businesses/secret-workshop")).status, 404);
  assert.equal((await request(ctx.app).get("/businesses/nope")).status, 404);
  assert.equal((await request(ctx.app).get("/businesses/Auki%20Bakery")).status, 404);
});
