// Loads (or removes) the six FICTIONAL leadership and board profiles shown on the About page, as
// ordinary Team & Named Contacts rows that staff can edit or delete in Records & lists.
//
//   node scripts/sample-profiles.js load      add the sample profiles (refuses if they are already there)
//   node scripts/sample-profiles.js remove    delete every sample profile again
//   node scripts/sample-profiles.js status    count the sample profiles that are there now
//
// Reads DB_* settings exactly like the app (see scripts/crm-sample.js). The people and portraits are
// invented. A row counts as a sample while its photo_path is one of /assets/sample-portrait-N.webp;
// that is how the About page labels it "Sample profile" and how `remove` finds it. Give a row a real
// portrait (or none) and it stops being a sample.
"use strict";

const { loadConfig } = require("../src/config");
const { createDb } = require("../src/db/knex");
const { audit } = require("../src/services/audit");

const PORTRAIT_PREFIX = "/assets/sample-portrait-";

const PROFILES = [
  ["Lani", "Wale", "Executive Director", "leadership", "Coordinates strategy and partnerships, keeping community priorities at the center of the association’s work."],
  ["Peter", "Nasi", "Programs Lead", "leadership", "Works with local partners to shape education, essential resources, and livelihoods programs."],
  ["Ruth", "Bisi", "Community Partnerships Lead", "leadership", "Builds relationships with community leaders and supports locally guided planning."],
  ["Daniel", "Ramo", "Board Chair", "board", "Guides governance and helps the association stay accountable to the communities it serves."],
  ["Anna", "Talo", "Treasurer", "board", "Supports financial oversight, planning, and careful stewardship of resources."],
  ["Simon", "Kavo", "Board Member", "board", "Brings community and education perspectives to the association’s direction."],
].map(([first_name, last_name, role_title, member_group, bio], i) => ({
  first_name, last_name, role_title, member_group, bio,
  photo_path: `${PORTRAIT_PREFIX}${i + 1}.webp`,
  is_public_contact: false,
  sort_order: 100 + i,
}));

const isSamplePortrait = (path) => typeof path === "string" && path.startsWith(PORTRAIT_PREFIX);
const sampleRows = (q) => q.where("photo_path", "like", `${PORTRAIT_PREFIX}%`);

async function countSample(db) {
  return { profiles: Number((await sampleRows(db("team_member")).count({ n: "*" }).first()).n) };
}

async function load(db) {
  return db.transaction(async (trx) => {
    if (await sampleRows(trx("team_member")).first("member_id")) {
      throw new Error("Sample profiles are already loaded. Run `remove` first to reload them.");
    }
    await trx("team_member").insert(PROFILES);
    await audit(trx, { userId: null, action: "create", tableName: "team_member", details: { event: "sample_profiles_load", profiles: PROFILES.length } });
    return { profiles: PROFILES.length };
  });
}

async function remove(db) {
  return db.transaction(async (trx) => {
    const removed = await sampleRows(trx("team_member")).del();
    if (removed) await audit(trx, { userId: null, action: "delete", tableName: "team_member", details: { event: "sample_profiles_remove", profiles: removed } });
    return { profiles: removed };
  });
}

async function main() {
  const cmd = process.argv[2];
  if (!["load", "remove", "status"].includes(cmd)) {
    console.error("Usage: node scripts/sample-profiles.js load | remove | status");
    process.exit(2);
  }
  const env = process.env;
  const config = loadConfig({ ...env, SESSION_SECRET: env.SESSION_SECRET || "x".repeat(32) });
  const db = createDb(config);
  try {
    console.log(`Database: ${config.db.host} / ${config.db.database} as ${config.db.user}`);
    const result = cmd === "load" ? await load(db) : cmd === "remove" ? await remove(db) : await countSample(db);
    console.log(`${cmd}:`, result);
  } catch (err) {
    console.error(`Failed: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await db.destroy();
  }
}

if (require.main === module) main();

module.exports = { load, remove, countSample, isSamplePortrait, PROFILES, PORTRAIT_PREFIX };
