// Shared by the tests (tests/helpers/testdb.js) and `npm run dev:local` (scripts/dev-local.js):
// sets a fresh PostgreSQL database up the SAME way production is set up. One copy of the steps, so
// the laptop database and the test database can't drift away from production.
//
//   1. infra/sql/01-roles.sql unchanged (creates srac_owner and srac_app), then the srac_app password
//   2. db/schema.sql, db/migrations/*.sql and db/seed.sql as srac_admin
//   3. optionally db/demo-seed.sql (FAKE demo content; never for production)
//
// `admin` is a connected pg Client logged in as srac_admin on the srac database. Every step is safe
// to run again.
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const sql = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), "utf8");

async function applyRoles(admin, appPassword) {
  await admin.query(sql("infra", "sql", "01-roles.sql"));
  // The password comes from our own random generator (hex), never from a user, so quoting is safe.
  if (!/^[0-9a-zA-Z]+$/.test(appPassword)) throw new Error("appPassword must be alphanumeric");
  await admin.query(`ALTER ROLE srac_app PASSWORD '${appPassword}'`);
}

async function applySchemaAndLookups(admin) {
  await admin.query(sql("db", "schema.sql"));
  const migrations = fs.readdirSync(path.join(ROOT, "db", "migrations")).sort();
  for (const filename of migrations.filter((file) => file.endsWith(".sql"))) {
    await admin.query(sql("db", "migrations", filename));
  }
  await admin.query(sql("db", "seed.sql"));
}

async function applyDemoSeed(admin) {
  await admin.query(sql("db", "demo-seed.sql"));
}

module.exports = { ROOT, applyRoles, applySchemaAndLookups, applyDemoSeed };
