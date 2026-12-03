// Checks the AI triage accuracy test set (scripts/triage-eval-set.json) is complete and well formed:
// 30+ cases (the IS 403 minimum), every inquiry type and pillar expected at least once, spam and
// not-spam cases, and only the values the app allows. No database and no AWS: it reads the JSON only.
// The accuracy run itself is scripts/triage-eval.js (run by hand, not in CI, because the real model
// costs money and needs AWS credentials).
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const set = require("../scripts/triage-eval-set.json");

const TYPES = ["Donor", "Funder", "University", "Business", "Volunteer/mentor", "Other"];
const PILLARS = ["Education", "Basic human needs", "Job creation"];
const RANGES = ["Under $100", "$100–$999", "$1,000–$9,999", "$10,000–$49,999", "$50,000+"];

test("the triage test set has at least 30 well-formed cases", () => {
  assert.ok(set.cases.length >= 30, `only ${set.cases.length} cases`);
  const ids = new Set();
  for (const c of set.cases) {
    assert.ok(!ids.has(c.id), `duplicate id ${c.id}`);
    ids.add(c.id);
    assert.ok(TYPES.includes(c.form_type), `${c.id}: form_type`);
    assert.ok(c.giving_range === null || RANGES.includes(c.giving_range), `${c.id}: giving_range`);
    assert.ok(typeof c.message === "string" && c.message.length > 0, `${c.id}: message`);
    const e = c.expected;
    assert.ok(TYPES.includes(e.type), `${c.id}: expected.type`);
    for (const p of e.pillar_any || [e.pillar]) assert.ok(p === null || PILLARS.includes(p), `${c.id}: pillar`);
    assert.ok(["low", "medium", "high"].includes(e.likely_value), `${c.id}: likely_value`);
    assert.equal(typeof e.spam, "boolean", `${c.id}: spam`);
    // Fictional data only: no real email addresses or links outside reserved test domains.
    assert.ok(!/@(?!example\.test)/.test(c.message), `${c.id}: email address in message`);
    for (const host of c.message.match(/www\.[^\s]+/g) || []) assert.match(host, /\.test\b/, `${c.id}: link must use .test`);
  }
});

test("the triage test set covers every type, every pillar, spam and not-spam", () => {
  const real = set.cases.filter((c) => !c.expected.spam);
  for (const t of TYPES) assert.ok(real.some((c) => c.expected.type === t), `no ${t} case`);
  for (const p of PILLARS) assert.ok(real.some((c) => c.expected.pillar === p), `no ${p} case`);
  assert.ok(real.some((c) => c.expected.pillar === null), "no no-pillar case");
  assert.ok(set.cases.filter((c) => c.expected.spam).length >= 3, "fewer than 3 spam cases");
  assert.ok(real.some((c) => c.form_type !== c.expected.type), "no case where the visitor picked the wrong type");
  for (const v of ["low", "medium", "high"]) assert.ok(real.some((c) => c.expected.likely_value === v), `no ${v} case`);
});
