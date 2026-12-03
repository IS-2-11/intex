// Loads (or removes) a believable set of SAMPLE field data: 6 programs and 22 field entries with
// metrics, so the public home page numbers and the pillar pages have something to show.
//
//   node scripts/field-sample.js load      add the sample programs and entries (refuses if already there)
//   node scripts/field-sample.js remove    delete every sample program and entry again
//   node scripts/field-sample.js status    count the sample rows and their approved totals
//
// Reads DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD/DB_SSL exactly like the app (DB_SSL=true uses
// the RDS certificate in db/certs). The app's own login (srac_app) has enough rights.
//
// WHY: the public numbers (src/services/metrics.js getPublicMetrics) only count APPROVED field
// entries, so a database with no reviewed fieldwork shows 0 everywhere. A professor ruling allows
// invented data if it is clearly labeled as sample, and if it can be taken out again.
//
// EVERYTHING HERE IS INVENTED. How the sample rows are marked (and how `remove`/`status` find them):
//   - programs are named "<Name> (sample)" and their description starts with "[Sample]";
//   - every client_uuid starts with the fixed prefix 5a5a5a5a-0000-4000-8000- (a valid v4-shaped UUID
//     that the phones never generate), and every entry note starts with "Sample entry: ".
// `remove` only touches rows with those marks, so real programs and entries are never deleted.
//
// No staff accounts are created: entries need a recorded_by user, so the script uses the database's
// active 'field' staff (or active admin/editor if there are none) and reviews with admin/editor
// staff. If there are none it stops with a clear error. No photos, stories or consent rows are added.
// Dates are relative to the day it is loaded (entries spread over the last ~90 days) and nothing
// is dated in the future.
"use strict";

const { loadConfig } = require("../src/config");
const { createDb } = require("../src/db/knex");
const { audit } = require("../src/services/audit");

const UUID_PREFIX = "5a5a5a5a-0000-4000-8000-";
const UUID_LIKE = `${UUID_PREFIX}%`;
const NAME_LIKE = "% (sample)";
const DESC_LIKE = "[Sample]%";
const NOTE_PREFIX = "Sample entry: ";
const DAY = 86400 * 1000;
const HOUR = 3600 * 1000;

// Six programs, two per pillar. The two jobs programs are businesses (they need a monthly cost
// target, SBD); the other four are projects (the CHECK in db/schema.sql forces their target to NULL).
// Coordinates are real places in each province and inside the schema's Solomon Islands range.
const PROGRAMS = [
  { key: "reading", name: "Malaita Village Reading Corners (sample)", pillar: "education", type: "project", province: "Malaita", place: "Auki", lat: -8.7676, lon: 160.7034, start: "2026-02-09",
    desc: "[Sample] Small reading corners with donated books in village primary schools, run by volunteer teachers." },
  { key: "fees", name: "Makira School Fees Support (sample)", pillar: "education", type: "project", province: "Makira-Ulawa", place: "Kirakira", lat: -10.4544, lon: 161.9205, start: "2026-03-02",
    desc: "[Sample] Part-payment of school fees and uniforms for children whose families cannot cover a full term." },
  { key: "tanks", name: "Guadalcanal Rainwater Tanks (sample)", pillar: "basic-needs", type: "project", province: "Guadalcanal", place: "Visale", lat: -9.5833, lon: 159.7833, start: "2026-01-19",
    desc: "[Sample] Rainwater tanks and gutters for households that walk far to fetch clean water." },
  { key: "hygiene", name: "Honiara Hygiene Kits (sample)", pillar: "basic-needs", type: "project", province: "Honiara", place: "White River", lat: -9.4333, lon: 159.9500, start: "2026-04-13",
    desc: "[Sample] Soap, buckets and hygiene teaching sessions for families in Honiara settlements." },
  { key: "carpentry", name: "Western Carpentry Workshop (sample)", pillar: "jobs", type: "business", province: "Western", place: "Gizo", lat: -8.1030, lon: 156.8400, start: "2026-02-23", cost: 18500,
    desc: "[Sample] A small carpentry business that builds school desks and trains young apprentices." },
  { key: "coconut", name: "Isabel Coconut Oil Co-op (sample)", pillar: "jobs", type: "business", province: "Isabel", place: "Buala", lat: -8.1450, lon: 159.5920, start: "2026-03-16", cost: 12000,
    desc: "[Sample] A village co-op that presses and sells virgin coconut oil." },
];

// One row per entry: [program key, type, days ago, review status, metrics, GPS fallback error or null, note].
// Approved people_served: 12 entries; approved employees: 4 business entries; 3 approved visits have no metrics.
const M = (o) => o;
const ENTRIES = [
  ["reading", "People served", 86, "Approved", M({ people_served: 45 }), null, "Opening week of two reading corners. Children borrowed books in the first days."],
  ["reading", "Visit", 80, "Approved", null, null, "Checked shelves and book condition with the head teacher. Needs more Pijin readers."],
  ["tanks", "People served", 78, "Approved", M({ people_served: 70 }), null, "Fourteen households now collect water from new tanks."],
  ["carpentry", "Business metrics", 74, "Approved", M({ employees: 5, hours_worked: 210, monthly_revenue: 14200, monthly_costs: 11800 }), null, "Monthly numbers from the workshop book. Desk order for a primary school."],
  ["fees", "People served", 71, "Approved", M({ people_served: 52 }), "timeout", "Term fees paid for pupils. GPS timed out under heavy cloud."],
  ["coconut", "Business metrics", 67, "Approved", M({ employees: 6, hours_worked: 260, monthly_revenue: 7900, monthly_costs: 6100 }), null, "Co-op pressed two batches this month."],
  ["hygiene", "People served", 63, "Approved", M({ people_served: 62 }), null, "Hygiene session and kit handout at the community hall."],
  ["tanks", "Visit", 58, "Approved", null, null, "Followed up on tank gutters after heavy rain. No leaks found."],
  ["reading", "People served", 55, "Approved", M({ people_served: 60 }), null, "Reading afternoon with parents and pupils from three villages."],
  ["carpentry", "People served", 51, "Approved", M({ people_served: 12 }), null, "Twelve apprentices attended the week of safety and measuring training."],
  ["tanks", "People served", 47, "Approved", M({ people_served: 55 }), "unavailable", "New tanks handed over. Phone had no GPS signal in the valley."],
  ["fees", "People served", 43, "Approved", M({ people_served: 41 }), null, "Uniforms and exercise books given to pupils."],
  ["coconut", "Business metrics", 38, "Approved", M({ employees: 4, hours_worked: 190, monthly_revenue: 8600, monthly_costs: 6400 }), null, "Sold oil at the Buala market. One member left, one joined."],
  ["hygiene", "People served", 33, "Approved", M({ people_served: 44 }), null, "Second round of kits for families in the settlement."],
  ["carpentry", "Business metrics", 29, "Approved", M({ employees: 4, hours_worked: 175, monthly_revenue: 12900, monthly_costs: 10700 }), "permission_denied", "Monthly numbers. Location permission was off on the phone."],
  ["reading", "People served", 24, "Approved", M({ people_served: 38 }), null, "Storytime day at the school reading corner."],
  ["tanks", "People served", 18, "Approved", M({ people_served: 48 }), null, "Third village joined the tank program."],
  ["coconut", "People served", 13, "Approved", M({ people_served: 10 }), null, "Ten new trainees learned pressing and bottling."],
  ["carpentry", "Business metrics", 9, "Approved", M({ employees: 6, hours_worked: 240, monthly_revenue: 15800, monthly_costs: 12300 }), null, "Busy month: two more desk orders."],
  // Not approved, so they never reach the public numbers.
  ["fees", "People served", 6, "Pending", M({ people_served: 33 }), null, "Waiting for review: pupils helped this term."],
  ["hygiene", "Visit", 4, "Pending", null, null, "Waiting for review: planning visit for the next kit handout."],
  ["tanks", "People served", 21, "Needs update", M({ people_served: 90 }), null, "Count looks too high compared with households listed."],
];
const REVIEW_NOTE = "Please check the number of people against the household list and resubmit.";

const pad = (n) => String(n).padStart(12, "0");
const sampleUuid = (i) => `${UUID_PREFIX}${pad(i + 1)}`;

const sampleEntries = (db) => db("field_entry").whereRaw("client_uuid::text LIKE ?", [UUID_LIKE]);
const samplePrograms = (db) => db("program").whereRaw("program_name LIKE ?", [NAME_LIKE]).whereRaw("description LIKE ?", [DESC_LIKE]);
const n = async (q) => Number((await q.count({ n: "*" }).first()).n);

// Sums of approved sample metrics (what the sample adds to the public numbers).
async function approvedTotal(db, metric) {
  const row = await db("entry_metric as em")
    .join("field_entry as fe", "fe.entry_id", "em.entry_id")
    .join("review_status as rs", "rs.review_status_id", "fe.review_status_id")
    .join("metric_type as mt", "mt.metric_type_id", "em.metric_type_id")
    .whereRaw("fe.client_uuid::text LIKE ?", [UUID_LIKE])
    .whereRaw("lower(rs.status_name) = 'approved'")
    .where("mt.metric_name", metric)
    .sum({ total: "em.metric_value" }).first();
  return Number(row.total || 0);
}

async function countSample(db) {
  const approved = db("field_entry as fe").join("review_status as rs", "rs.review_status_id", "fe.review_status_id")
    .whereRaw("fe.client_uuid::text LIKE ?", [UUID_LIKE]).whereRaw("lower(rs.status_name) = 'approved'");
  return {
    programs: await n(samplePrograms(db)),
    entries: await n(sampleEntries(db)),
    approvedEntries: await n(approved),
    peopleServed: await approvedTotal(db, "people_served"),
    employees: await approvedTotal(db, "employees"),
  };
}

function need(value, what) {
  if (value === undefined) throw new Error(`Missing lookup value: ${what}. Has db/seed.sql been applied?`);
  return value;
}

async function load(db, { now = Date.now() } = {}) {
  return db.transaction(async (trx) => {
    const existing = (await n(samplePrograms(trx))) + (await n(sampleEntries(trx)));
    if (existing) throw new Error("Sample field data is already loaded. Run `remove` first to reload it.");

    const map = async (table, key, id) => Object.fromEntries((await trx(table).select(key, id)).map((r) => [r[key], r[id]]));
    const L = {
      pillar: await map("pillar", "slug", "pillar_id"),
      province: await map("province", "province_name", "province_id"),
      entryType: await map("entry_type", "type_name", "entry_type_id"),
      review: await map("review_status", "status_name", "review_status_id"),
      metric: await map("metric_type", "metric_name", "metric_type_id"),
    };

    const staffOf = (roles) => trx("staff_user as u").join("role as r", "r.role_id", "u.role_id")
      .where("u.is_active", true).whereIn("r.role_name", roles).orderBy("u.user_id").pluck("u.user_id");
    const reviewers = await staffOf(["admin", "editor"]);
    if (!reviewers.length) throw new Error("No active admin/editor staff found. Field entries need a recorded_by user, and this script never creates staff accounts.");
    const fieldStaff = await staffOf(["field"]);
    const recorders = fieldStaff.length ? fieldStaff : reviewers;

    const programIds = {};
    for (const p of PROGRAMS) {
      const [row] = await trx("program").insert({
        program_name: p.name, program_type: p.type, pillar_id: need(L.pillar[p.pillar], `pillar ${p.pillar}`), description: p.desc,
        province_id: need(L.province[p.province], `province ${p.province}`), location_name: p.place,
        latitude: p.lat, longitude: p.lon, start_date: p.start, program_status: "active",
        monthly_cost_target: p.type === "business" ? p.cost : null, is_published: true,
      }).returning("program_id");
      programIds[p.key] = row.program_id;
    }

    for (const [i, [key, type, days, status, metrics, gpsError, note]] of ENTRIES.entries()) {
      const prog = PROGRAMS.find((p) => p.key === key);
      const device = now - days * DAY - (i % 5) * HOUR;
      const gps = !gpsError;
      const reviewed = status !== "Pending";
      const [row] = await trx("field_entry").insert({
        client_uuid: sampleUuid(i),
        program_id: programIds[key],
        entry_type_id: need(L.entryType[type], `entry_type ${type}`),
        entry_date: new Date(device).toISOString().slice(0, 10),
        location_source: gps ? "gps" : "program",
        gps_error: gps ? null : gpsError,
        // A small, repeatable offset (~100 m) so GPS points sit near the program, not on it.
        latitude: gps ? +(prog.lat + ((i % 4) - 1.5) * 0.001).toFixed(6) : null,
        longitude: gps ? +(prog.lon + ((i % 3) - 1) * 0.001).toFixed(6) : null,
        gps_accuracy_m: gps ? 5 + ((i * 7) % 21) : null,
        gps_captured_at: gps ? new Date(device) : null,
        note: NOTE_PREFIX + note,
        recorded_by_user_id: recorders[i % recorders.length],
        review_status_id: need(L.review[status], `review_status ${status}`),
        reviewed_by_user_id: reviewed ? reviewers[i % reviewers.length] : null,
        reviewed_at: reviewed ? new Date(Math.min(now - HOUR, device + 2 * DAY + (i % 6) * HOUR)) : null,
        review_note: status === "Needs update" ? REVIEW_NOTE : null,
        device_created_at: new Date(device),
        synced_at: new Date(Math.min(now - HOUR, device + (2 + (i % 4)) * HOUR)),
      }).returning("entry_id");
      for (const [name, value] of Object.entries(metrics || {})) {
        await trx("entry_metric").insert({ entry_id: row.entry_id, metric_type_id: need(L.metric[name], `metric_type ${name}`), metric_value: value });
      }
    }

    const totals = await countSample(trx);
    await audit(trx, { userId: null, action: "create", tableName: "field_entry", details: { event: "field_sample_load", programs: PROGRAMS.length, entries: ENTRIES.length } });
    return { ...totals, staffUsed: new Set([...recorders, ...reviewers]).size };
  });
}

async function remove(db) {
  return db.transaction(async (trx) => {
    const entryIds = await sampleEntries(trx).pluck("entry_id");
    const del = (table, col, ids) => (ids.length ? trx(table).whereIn(col, ids).del() : 0);

    // Anything staff attached to the sample entries after loading, in foreign-key-safe order.
    await del("donor_update_source", "entry_id", entryIds);
    await del("entry_version", "entry_id", entryIds);
    const photoIds = entryIds.length ? await trx("photo").whereIn("entry_id", entryIds).pluck("photo_id") : [];
    await del("photo_consent", "photo_id", photoIds);
    await del("photo", "entry_id", entryIds);
    // A story keeps living without its source entry.
    if (entryIds.length) await trx("story").whereIn("entry_id", entryIds).update({ entry_id: null });
    const removedEntries = await del("field_entry", "entry_id", entryIds); // entry_metric cascades

    // Sample programs: only when nothing real still points at them, otherwise skip and report.
    const programIds = await samplePrograms(trx).pluck("program_id");
    const skippedPrograms = [];
    const removable = [];
    for (const id of programIds) {
      const realEntry = await n(trx("field_entry").where({ program_id: id }));
      const realStory = await n(trx("story").where({ program_id: id }));
      if (realEntry || realStory) skippedPrograms.push(id);
      else removable.push(id);
    }
    // Programs can have draft/publish history (content_version). A version must belong to exactly one
    // page/story/program (CHECK num_nonnulls = 1), so setting program_id to NULL would be refused:
    // the history of a program that is being deleted is deleted with it.
    if (removable.length) await trx("content_version").whereIn("program_id", removable).del();
    const removedPrograms = await del("program", "program_id", removable);

    if (removedEntries || removedPrograms) {
      await audit(trx, { userId: null, action: "delete", tableName: "field_entry", details: { event: "field_sample_remove", entries: removedEntries, programs: removedPrograms } });
    }
    return { programs: removedPrograms, entries: removedEntries, skippedPrograms };
  });
}

async function main() {
  const cmd = process.argv[2];
  if (!["load", "remove", "status"].includes(cmd)) {
    console.error("Usage: node scripts/field-sample.js load | remove | status");
    process.exit(2);
  }
  const env = process.env;
  const config = loadConfig({ ...env, SESSION_SECRET: env.SESSION_SECRET || "x".repeat(32) });
  const db = createDb(config);
  try {
    console.log(`Database: ${config.db.host} / ${config.db.database} as ${config.db.user}`);
    const result = cmd === "load" ? await load(db) : cmd === "remove" ? await remove(db) : await countSample(db);
    console.log(`${cmd}:`, result);
    if (cmd === "remove" && result.skippedPrograms.length) console.log("Note: some sample programs are still used by real entries or stories, so they were kept.");
  } catch (err) {
    console.error(`Failed: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await db.destroy();
  }
}

if (require.main === module) main();

module.exports = { load, remove, countSample, PROGRAMS, ENTRIES, UUID_PREFIX };
