// Starts a throwaway PostgreSQL 18 server for tests (npm devDependency "embedded-postgres") and
// sets it up the SAME way production is set up, so tests catch permission and schema problems:
//   1. start the server with an admin login called srac_admin (like RDS)
//   2. run infra/sql/01-roles.sql unchanged (creates srac_owner and srac_app)
//   3. run db/schema.sql and db/seed.sql as srac_admin (they switch to srac_owner themselves)
//   (steps 2-3 live in scripts/lib/dbsetup.js, shared with `npm run dev:local`)
//   4. hand back a connection for the app role, srac_app, which only has DML rights
// Everything lives in a temp directory that is removed on stop(). Passwords are random per run.
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const net = require("node:net");
const path = require("node:path");
const crypto = require("node:crypto");
const EmbeddedPostgres = require("embedded-postgres").default;
const { Client } = require("pg");

const { applyRoles, applySchemaAndLookups, applyDemoSeed } = require("../../scripts/lib/dbsetup");

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// options.demo: also load db/demo-seed.sql (fake demo data)
async function startTestDatabase(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "srac-test-pg-"));
  const port = await freePort();
  const adminPassword = crypto.randomBytes(16).toString("hex");
  const appPassword = crypto.randomBytes(16).toString("hex");

  const pg = new EmbeddedPostgres({
    databaseDir: path.join(dir, "data"),
    port,
    user: "srac_admin",
    password: adminPassword,
    persistent: false,
    // Some npm versions skip the package's install script; this rebuilds the Linux library
    // links at start-up instead.
    autoRehydrateSymlinks: true,
    onLog: () => {},
    onError: () => {},
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase("srac");

  const admin = new Client({ host: "127.0.0.1", port, user: "srac_admin", password: adminPassword, database: "srac" });
  await admin.connect();
  try {
    await applyRoles(admin, appPassword);
    await applySchemaAndLookups(admin);
    if (options.demo) await applyDemoSeed(admin);
  } finally {
    await admin.end();
  }

  return {
    // Settings in the same shape the app reads from Beanstalk.
    env: {
      DB_HOST: "127.0.0.1",
      DB_PORT: String(port),
      DB_NAME: "srac",
      DB_USER: "srac_app",
      DB_PASSWORD: appPassword,
      DB_SSL: "false",
    },
    // For tests that need to do things the app role may not (e.g. run schema.sql twice).
    adminClient: async () => {
      const c = new Client({ host: "127.0.0.1", port, user: "srac_admin", password: adminPassword, database: "srac" });
      await c.connect();
      return c;
    },
    async stop() {
      try {
        await pg.stop();
      } finally {
        // Windows can hold files for a moment; leftovers in the OS temp dir are harmless.
        try {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        } catch {
          /* ignore */
        }
      }
    },
  };
}

module.exports = { startTestDatabase };
