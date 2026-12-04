// Loads (or removes) the DEMO EXTRAS: sample data for the screens that are still empty on the
// client-demo site, once the CRM, field and presentation samples are loaded:
//   1. financial documents on /financial-reports (one published sample row per section and type group),
//   2. email history on the CRM inquiry page (one logged staff reply on about 7 sample inquiries),
//   3. one sync conflict, so /admin/conflicts and the compare screen show an item,
//   4. AI triage suggestions on the sample inquiries (separate `triage` command).
//
//   node scripts/demo-extras.js status    count what is there now
//   node scripts/demo-extras.js load      add 1-3 (refuses if they are already there)
//   node scripts/demo-extras.js triage    run the app's own triage on sample inquiries that have none yet
//   node scripts/demo-extras.js remove    delete exactly what `load` and `triage` added
//
// Run scripts/crm-sample.js and scripts/field-sample.js (or presentation-sample.js) FIRST: parts 2 and 3
// attach to their rows. If those rows are missing, that part is skipped and `load` says so.
//
// Reads DB_* settings exactly like the app (see scripts/crm-sample.js). The app's own login (srac_app)
// has SELECT/INSERT/UPDATE/DELETE on every table (infra/sql/01-roles.sql), which is all this needs.
// No staff accounts are created, no email is sent, and nothing real is touched.
//
// Run locally:  node scripts/demo-extras.js load
// Run on live (Beanstalk, through Session Manager, from /var/app/current, with the running app's own
// settings, nothing is printed; ask Charlie first, and run `status` first):
//   PID=$(pgrep -f "node server.js" | head -1); NODE=$(command -v node); sudo xargs -0 -a /proc/$PID/environ sh -c 'exec env -i "$@" '"$NODE"' scripts/demo-extras.js status' _
// Undo: `node scripts/demo-extras.js remove` (same one-liner with `remove`).
//
// EVERYTHING HERE IS INVENTED and labelled sample. How each part is marked (how `status`/`remove` find it):
//   - documents: title ends with " (sample)" AND file_path is /assets/sample-docs/sample-document.pdf
//     (one tiny placeholder PDF in public/assets/sample-docs/; the page only accepts PDFs under /assets/);
//   - email history: an email_log row of type "Staff reply" tied to a sample CRM inquiry, plus the
//     contact_note the app writes with every reply, whose subject ends in "(sample)"
//     (note text "[Email reply #<email_id>] Subject: ... (sample)"). email_log has no marker column,
//     so the note is the marker: `remove` reads the email ids from those notes;
//   - conflict: an entry_version row (is_conflict, undecided) on a sample field entry
//     (client_uuid 5a5a5a5a-... or 5b5b5b5b-...) whose data_snapshot has "demo_extras": {"sample": true, ...};
//   - triage: ai_triage rows (and any triage_override rows on them) for inquiries of contacts whose
//     email ends in +sample@example.com (the crm-sample.js marker).
"use strict";

const { loadConfig } = require("../src/config");
const { createDb } = require("../src/db/knex");
const { audit } = require("../src/services/audit");
const { createTriage } = require("../src/services/triage");
const { createAiProvider } = require("../src/services/aiProvider");

const CRM_MARK = "+sample@example.com"; // same marker as scripts/crm-sample.js
const ENTRY_UUID_PREFIXES = ["5a5a5a5a-0000-4000-8000-", "5b5b5b5b-0000-4000-8000-"]; // field-sample, presentation-sample
const DOC_PATH = "/assets/sample-docs/sample-document.pdf";
const DOC_SUFFIX = " (sample)";
const DAY = 86400 * 1000;
const HOUR = 3600 * 1000;
const REPLY_COUNT = 7; // "roughly 6-8" inquiries get a logged reply
const REPLY_NOTE_RE = "^\\[Email reply #[0-9]+\\] Subject: [^\\n]*\\(sample\\)\\n"; // Postgres regex

// ---- 1. Financial documents ----------------------------------------------------------------
// [doc_type name, title, year]. year = null for standing records (shown for every year). Every doc_type
// below must match a name in src/services/financialReports.js; annual types need a year
// (doc_type.requires_reporting_year), so the annual ones are given for the two years the
// presentation sample uses. WHY no "Form 990": SR&C is in the Solomon Islands, not the US.
const DOCUMENTS = [
  ["Annual report", "Annual report 2026", 2026],
  ["Annual report", "Annual report 2025", 2025],
  ["Audited financial statements", "Audited financial statements 2025", 2025],
  ["Reviewed financial statements", "Reviewed financial statements 2026", 2026],
  ["Annual regulatory filing", "Annual return to the registrar 2026", 2026],
  ["Annual regulatory filing", "Annual return to the registrar 2025", 2025],
  ["Registration and tax status", "Certificate of registration", null],
  ["Board roster and affiliations", "Board of directors and affiliations", null],
  ["Bylaws", "Bylaws (constitution)", null],
  ["Conflict of interest policy", "Conflict of interest policy", null],
  ["Executive compensation policy", "Executive compensation policy", null],
  ["Financial policy and internal controls", "Financial policy and internal controls", null],
  ["Expense reimbursement policy", "Expense reimbursement policy", null],
  ["Whistleblower policy", "Whistleblower policy", null],
  ["Use of funds and donor reporting", "Use of funds report for donors", null],
];

const sampleDocs = (q) => q("document").where("file_path", DOC_PATH).where("title", "like", `%${DOC_SUFFIX}`);

// ---- 2. Email history -----------------------------------------------------------------------
const replyBody = (first) =>
  `Dear ${first},\n\nThank you for writing to Solomon Rise & Care. A member of our team has read your message and will follow up with more details soon.\n\nWarm regards,\nThe Solomon Rise & Care team\n\n(Sample reply for the demo. Nothing was sent.)`;

// Sample inquiries (not spam) that are already marked answered, one per contact, oldest first.
async function replyCandidates(db) {
  return db("inquiry as i").join("contact as c", "c.contact_id", "i.contact_id")
    .whereRaw("lower(c.email) LIKE ?", [`%${CRM_MARK}`]).where("i.is_spam", false).whereNotNull("i.first_response_at")
    .orderBy("i.inquiry_id")
    .select("i.inquiry_id", "i.submitted_at", "i.first_response_at", "c.contact_id", "c.email", "c.first_name");
}

// Email ids written by this script, read back from the marker notes of sample contacts.
async function sampleReplyNotes(db) {
  return db("contact_note as n").join("contact as c", "c.contact_id", "n.contact_id")
    .whereRaw("lower(c.email) LIKE ?", [`%${CRM_MARK}`]).whereRaw("n.note_text ~ ?", [REPLY_NOTE_RE])
    .select("n.note_id", db.raw("substring(n.note_text from '^\\[Email reply #([0-9]+)\\]')::int as email_id"));
}

// ---- 3. Sync conflict -------------------------------------------------------------------------
const sampleEntries = (db) => db("field_entry as e").where((q) => {
  for (const p of ENTRY_UUID_PREFIXES) q.orWhereRaw("e.client_uuid::text LIKE ?", [`${p}%`]);
});
const sampleConflicts = (db) => db("entry_version").where({ is_conflict: true }).whereRaw("data_snapshot->'demo_extras'->>'sample' = 'true'");

// ---- 4. Triage --------------------------------------------------------------------------------
const sampleInquiryIds = (db) => db("inquiry as i").join("contact as c", "c.contact_id", "i.contact_id")
  .whereRaw("lower(c.email) LIKE ?", [`%${CRM_MARK}`]).select("i.inquiry_id");

const n = async (q) => Number((await q.count({ n: "*" }).first()).n);

async function countSample(db) {
  return {
    documents: await n(sampleDocs(db)),
    emailReplies: (await sampleReplyNotes(db)).length,
    conflicts: await n(sampleConflicts(db)),
    triageRows: await n(db("ai_triage").whereIn("inquiry_id", sampleInquiryIds(db))),
  };
}

async function load(db, { now = Date.now() } = {}) {
  return db.transaction(async (trx) => {
    const there = await countSample(trx);
    if (there.documents || there.emailReplies || there.conflicts) {
      throw new Error("Demo extras are already loaded. Run `remove` first to reload them.");
    }
    const warnings = [];

    // Staff: existing active admin/editor users only. Never creates accounts.
    const staff = await trx("staff_user as u").join("role as r", "r.role_id", "u.role_id")
      .where("u.is_active", true).whereIn("r.role_name", ["admin", "editor"]).orderBy("u.user_id").pluck("u.user_id");

    // 1. documents
    const types = Object.fromEntries((await trx("doc_type").select("type_name", "doc_type_id")).map((t) => [t.type_name, t.doc_type_id]));
    for (const [type, title, year] of DOCUMENTS) {
      if (types[type] === undefined) throw new Error(`Missing doc_type "${type}". Has db/seed.sql been applied?`);
      await trx("document").insert({
        title: title + DOC_SUFFIX, doc_type_id: types[type], period_year: year, file_path: DOC_PATH,
        is_published: true, published_at: new Date(now - 3 * DAY),
      });
    }

    // 2. email history
    let emailReplies = 0;
    if (!staff.length) warnings.push("no active admin/editor staff: email history skipped");
    else {
      const candidates = await replyCandidates(trx);
      if (!candidates.length) warnings.push("no answered sample inquiries (run scripts/crm-sample.js first): email history skipped");
      const seen = new Set();
      const typeRow = await trx("email_type").where({ type_name: "Staff reply" }).first("email_type_id");
      for (const c of candidates) {
        if (emailReplies >= REPLY_COUNT) break;
        if (seen.has(c.contact_id)) continue;
        seen.add(c.contact_id);
        const sentAt = new Date(c.first_response_at);
        const [{ email_id: emailId }] = await trx("email_log")
          .insert({ inquiry_id: c.inquiry_id, email_type_id: typeRow.email_type_id, to_address: c.email, sent_at: sentAt, delivery_status: "sent" })
          .returning("email_id");
        // Same shape the app writes in mailer.enqueueStaffReply, so the CRM page and mailer read it the same way.
        const { max } = await trx("contact_note").where({ contact_id: c.contact_id }).max({ max: "note_num" }).first();
        await trx("contact_note").insert({
          contact_id: c.contact_id, note_num: (max || 0) + 1, author_user_id: staff[emailReplies % staff.length], created_at: sentAt,
          note_text: `[Email reply #${emailId}] Subject: Re: your message to Solomon Rise & Care (sample)\n\n${replyBody(c.first_name)}`,
        });
        emailReplies += 1;
      }
    }

    // 3. one conflict on a sample entry that has at least one metric
    let conflicts = 0;
    const entry = await sampleEntries(trx).join("entry_metric as m", "m.entry_id", "e.entry_id")
      .orderBy("e.entry_id").first("e.entry_id", "e.program_id", "e.entry_type_id", "e.version_no", "e.note", "e.recorded_by_user_id",
        "e.location_source", "e.gps_error", "e.latitude", "e.longitude", "e.gps_accuracy_m", "e.gps_captured_at", "e.client_uuid",
        trx.raw("to_char(e.entry_date, 'YYYY-MM-DD') as entry_date"));
    if (!entry) warnings.push("no sample field entries (run scripts/field-sample.js first): conflict skipped");
    else {
      // A conflict means "the phone edited version N but the office is already past N" (fieldEntries.js).
      // Sample entries are still at version 1, so the office copy is moved to version 2 (remove moves it back).
      const before = entry.version_no;
      await trx("field_entry").where({ entry_id: entry.entry_id }).update({ version_no: before + 1 });
      const metrics = await trx("entry_metric").where({ entry_id: entry.entry_id }).orderBy("metric_type_id").select("metric_type_id", "metric_value");
      const phoneMetrics = metrics.map((m, i) => ({ metric_type_id: m.metric_type_id, metric_value: i === 0 ? Number(m.metric_value) + 4 : Number(m.metric_value) }));
      const { max } = await trx("entry_version").where({ entry_id: entry.entry_id }).max({ max: "version_num" }).first();
      await trx("entry_version").insert({
        entry_id: entry.entry_id, version_num: Math.max(max || 0, before + 1) + 1, edited_by_user_id: entry.recorded_by_user_id,
        edited_at: new Date(now - 2 * HOUR), is_conflict: true,
        data_snapshot: JSON.stringify({
          client_uuid: entry.client_uuid, base_version: before, program_id: entry.program_id, entry_type_id: entry.entry_type_id, entry_date: entry.entry_date,
          note: `${entry.note || ""} [Sample phone edit made offline, before the office's change.]`.trim(),
          location: { location_source: entry.location_source, gps_error: entry.gps_error, latitude: entry.latitude, longitude: entry.longitude, gps_accuracy_m: entry.gps_accuracy_m, gps_captured_at: entry.gps_captured_at },
          metrics: phoneMetrics, photos: [], device_created_at: new Date(now - 26 * HOUR).toISOString(),
          demo_extras: { sample: true, office_version_before: before }, // the marker `remove` looks for
        }),
      });
      conflicts = 1;
    }

    await audit(trx, { userId: null, action: "create", tableName: "document", details: { event: "demo_extras_load", documents: DOCUMENTS.length, emailReplies, conflicts } });
    return { documents: DOCUMENTS.length, emailReplies, conflicts, staffUsed: staff.length, warnings };
  });
}

// Runs the app's own triage (src/services/triage.js) on sample inquiries without an ai_triage row.
// The service enforces the daily cap and falls back to keyword rules on any error. Nothing is emailed.
// `provider` is injectable for tests; by default it is built from the config like the app does.
async function triageSamples(db, config, { provider } = {}) {
  // WHY "rules" when AI is off: runTriage skips everything in "off" mode, but this command exists to fill
  // the screen, so local runs use the keyword rules (no AWS). Production keeps its configured provider.
  const ai = config.ai.provider === "off" ? { ...config.ai, provider: "rules" } : config.ai;
  const triage = createTriage({ db, config: { ...config, ai }, provider: provider === undefined ? createAiProvider(ai) : provider });
  const ids = await db("inquiry").whereIn("inquiry_id", sampleInquiryIds(db))
    .whereNotExists(function none() { this.select(db.raw("1")).from("ai_triage as t").whereRaw("t.inquiry_id = inquiry.inquiry_id"); })
    .orderBy("inquiry_id").pluck("inquiry_id");
  const sources = {};
  for (const id of ids) { // one at a time: simple, and keeps the daily cap check accurate
    const out = await triage.runTriage(id);
    if (out.skipped) continue;
    sources[out.source] = (sources[out.source] || 0) + 1;
  }
  return { triaged: Object.values(sources).reduce((a, b) => a + b, 0), bySource: sources, provider: ai.provider };
}

async function remove(db) {
  return db.transaction(async (trx) => {
    // Triage: only rows of sample inquiries (overrides first: they reference the triage rows).
    const triageIds = await trx("ai_triage").whereIn("inquiry_id", sampleInquiryIds(trx)).pluck("triage_id");
    if (triageIds.length) await trx("triage_override").whereIn("triage_id", triageIds).del();
    const triageRows = triageIds.length ? await trx("ai_triage").whereIn("triage_id", triageIds).del() : 0;

    // Email history: notes carry the email ids (see header).
    const notes = await sampleReplyNotes(trx);
    const emailIds = notes.map((r) => r.email_id);
    if (notes.length) await trx("contact_note").whereIn("note_id", notes.map((r) => r.note_id)).del();
    const emailReplies = emailIds.length ? await trx("email_log").whereIn("email_id", emailIds).del() : 0;

    // Conflict: delete the phone copy; put the office copy back to its old version only if nobody has
    // decided on or edited it since (version_no still exactly one above the saved value).
    const copies = await sampleConflicts(trx).select("version_id", "entry_id", "is_chosen", "data_snapshot");
    for (const c of copies) {
      const before = Number(c.data_snapshot?.demo_extras?.office_version_before);
      if (c.is_chosen === null && Number.isInteger(before)) {
        await trx("field_entry").where({ entry_id: c.entry_id, version_no: before + 1 }).update({ version_no: before });
      }
    }
    const conflicts = copies.length ? await trx("entry_version").whereIn("version_id", copies.map((c) => c.version_id)).del() : 0;

    const documents = await sampleDocs(trx).del();

    if (documents || emailReplies || conflicts || triageRows) {
      await audit(trx, { userId: null, action: "delete", tableName: "document", details: { event: "demo_extras_remove", documents, emailReplies, conflicts, triageRows } });
    }
    return { documents, emailReplies, conflicts, triageRows };
  });
}

async function main() {
  const cmd = process.argv[2];
  if (!["load", "remove", "status", "triage"].includes(cmd)) {
    console.error("Usage: node scripts/demo-extras.js load | triage | remove | status");
    process.exit(2);
  }
  const env = process.env;
  const config = loadConfig({ ...env, SESSION_SECRET: env.SESSION_SECRET || "x".repeat(32) });
  const db = createDb(config);
  try {
    console.log(`Database: ${config.db.host} / ${config.db.database} as ${config.db.user}`);
    const result = cmd === "load" ? await load(db) : cmd === "remove" ? await remove(db) : cmd === "triage" ? await triageSamples(db, config) : await countSample(db);
    console.log(`${cmd}:`, result);
  } catch (err) {
    console.error(`Failed: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await db.destroy();
  }
}

if (require.main === module) main();

module.exports = { load, remove, countSample, triageSamples, DOCUMENTS, DOC_PATH, CRM_MARK };
