// Accuracy test for the AI inquiry triage (IS 403 requirement: test the AI on 30+ inquiries and
// write up the results). Runs every case in scripts/triage-eval-set.json through the REAL triage
// code (src/services/triage.js runTriage) and compares its suggestion with what staff should choose.
//
//   node scripts/triage-eval.js                       keyword rules only (no AWS, runs anywhere)
//   node scripts/triage-eval.js --provider bedrock    the real model on Amazon Bedrock (see below)
//   ... --out <folder>                                also save results.csv and summary.json there
//
// WHY a throwaway database: runTriage reads lookups from PostgreSQL and writes ai_triage rows, so we
// use the same embedded PostgreSQL the tests use (tests/helpers/testdb.js; needs `npm ci` with dev
// dependencies, and must NOT run as root). The live database is never touched, and nothing is emailed.
//
// Bedrock mode needs AWS credentials that may call bedrock:InvokeModel in us-east-2 (for example
// `AWS_PROFILE=intex` on a teammate's computer). Model id: AI_MODEL_ID (default zai.glm-5, the same
// as production). Each case is one model call (~40 calls; a few cents). If a call fails or returns
// bad JSON, the app falls back to keyword rules; the report counts those so a fallback is never
// mistaken for an AI answer.
//
// EVERY test inquiry is invented (see the "about" note in the JSON). No real personal data.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { startTestDatabase } = require("../tests/helpers/testdb");
const { createDb } = require("../src/db/knex");
const { createTriage, RULES_SOURCE } = require("../src/services/triage");
const { createBedrockProvider } = require("../src/services/aiProvider");
const { saveInquiry, getFormLookups } = require("../src/services/inquiries");
const { loadConfig } = require("../src/config");

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const providerName = opt("provider", "rules");
const outDir = opt("out", null);
if (!["rules", "bedrock"].includes(providerName)) { console.error('--provider must be "rules" or "bedrock"'); process.exit(2); }

// Background text for the long-message case (E4). WHY no pillar words in it: the case tests whether
// the key sentence AFTER the model's 2,000-character cut-off is lost, so the filler must not give it away.
const FILLER = "Our foundation was started in 1987 by three siblings in Oregon who wanted to give back after a long career in farming equipment. Over the years we have supported many small charities, and our trustees meet twice a year to review requests. ";
const pad = (n) => FILLER.repeat(Math.ceil(n / FILLER.length)).slice(0, n);

async function main() {
  const set = JSON.parse(fs.readFileSync(path.join(__dirname, "triage-eval-set.json"), "utf8"));
  const testDb = await startTestDatabase();
  let db = null;
  const results = [];
  try {
    const config = loadConfig({ ...testDb.env, NODE_ENV: "test" });
    db = createDb(config);
    const ai = { provider: providerName, modelId: (process.env.AI_MODEL_ID || "zai.glm-5").trim(), dailyCap: 1000,
      region: process.env.AWS_REGION || "us-east-2", timeoutMs: 30000 }; // same timeout as production
    const provider = providerName === "bedrock" ? createBedrockProvider({ region: ai.region, modelId: ai.modelId }) : null;
    const triage = createTriage({ db, config: { ...config, ai }, provider });

    const lookups = await getFormLookups(db);
    const byName = (list, n) => list.find((x) => x.name === n);
    const ranges = await db("giving_range").select("giving_range_id as id", "range_label as name");
    for (const c of set.cases) {
      const message = c.pad_before ? `${pad(c.pad_before)}\n\n${c.message}` : c.message;
      const formType = byName(lookups.inquiryTypes, c.form_type);
      const { inquiryId } = await saveInquiry(db, {
        values: {
          inquiryTypeId: formType.id, firstName: "Test", lastName: c.id, email: `${c.id.toLowerCase()}@example.test`, phone: "",
          organization: "", individual: true, jobTitle: "", countryId: lookups.countries[0].id, stateRegion: "",
          // WHY the form's pillar/support boxes are always the first option: the triage never reads
          // them, so they cannot help or hurt the score.
          pillarIds: [lookups.pillars[0].id], supportTypeIds: [lookups.supportTypes[0].id],
          givingRangeId: c.giving_range ? byName(ranges, c.giving_range).id : null, universityProgram: "", message, newsletter: false,
        },
        typeName: c.form_type, sourcePage: "/inquire", isSpam: false, // form-level spam checks would skip triage
      });
      const started = Date.now();
      await triage.runTriage(inquiryId);
      const got = await triage.getLatest(inquiryId);
      const exp = c.expected;
      const pillarOk = (exp.pillar_any || [exp.pillar]).includes(got.pillar_name ?? null);
      const row = {
        id: c.id, group: c.group, edge: c.edge, form_type: c.form_type, giving_range: c.giving_range || "",
        source: got.model_name === RULES_SOURCE ? "rules" : "ai", seconds: ((Date.now() - started) / 1000).toFixed(1),
        exp_type: exp.type, got_type: got.type_name, type_ok: exp.spam ? null : got.type_name === exp.type,
        exp_pillar: (exp.pillar_any ? exp.pillar_any.map((p) => p ?? "none").join(" or ") : exp.pillar ?? "none"), got_pillar: got.pillar_name ?? "none",
        pillar_ok: exp.spam ? null : pillarOk,
        exp_value: exp.likely_value, got_value: got.likely_value ?? "none", value_ok: exp.spam ? null : got.likely_value === exp.likely_value,
        exp_spam: exp.spam, got_spam: Boolean(got.spam_flag), spam_ok: Boolean(got.spam_flag) === exp.spam,
      };
      // "All correct" = what staff could Accept without changing anything.
      row.all_ok = row.spam_ok && (exp.spam || (row.type_ok && row.pillar_ok && row.value_ok));
      results.push(row);
      process.stdout.write(`${row.all_ok ? "ok  " : "MISS"} ${c.id.padEnd(3)} ${row.source.padEnd(5)} type=${row.got_type} pillar=${row.got_pillar} value=${row.got_value} spam=${row.got_spam}\n`);
    }
  } finally {
    // Always stop the throwaway database, even after an error (a running server keeps Node alive).
    if (db) await db.destroy();
    await testDb.stop();
  }

  const summary = summarize(results);
  console.log("\n" + JSON.stringify(summary, null, 2));
  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "results.csv"), toCsv(results));
    fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
    console.log(`Saved results.csv and summary.json in ${outDir}`);
  }
}

function pct(rows, key) {
  const scored = rows.filter((r) => r[key] !== null);
  const ok = scored.filter((r) => r[key]).length;
  return { correct: ok, scored: scored.length, accuracy: scored.length ? Math.round((ok / scored.length) * 1000) / 10 : null };
}

function summarize(rows) {
  const tp = rows.filter((r) => r.exp_spam && r.got_spam).length;
  const fp = rows.filter((r) => !r.exp_spam && r.got_spam).length;
  const fn = rows.filter((r) => r.exp_spam && !r.got_spam).length;
  return {
    provider: providerName, cases: rows.length,
    answered_by: { ai: rows.filter((r) => r.source === "ai").length, rules: rows.filter((r) => r.source === "rules").length },
    all_fields_correct: pct(rows, "all_ok"),
    // Type, pillar and value are scored on real (non-spam) inquiries only: for spam only the flag matters.
    type: pct(rows, "type_ok"), pillar: pct(rows, "pillar_ok"), likely_value: pct(rows, "value_ok"), spam_flag: pct(rows, "spam_ok"),
    spam_detail: { caught: tp, missed: fn, false_alarms: fp },
    misses: rows.filter((r) => !r.all_ok).map((r) => r.id),
  };
}

function toCsv(rows) {
  const cols = Object.keys(rows[0]);
  const cell = (v) => { const s = v === null ? "n/a" : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
