// `npm run dev:local`: the whole app on your own computer with a real local PostgreSQL 18.
//
//   npm ci && npm run dev:local          then open http://localhost:3000
//   npm run dev:local -- --reset         wipe and recreate the local database (and demo data)
//   npm run dev:code                     prints the current two-step codes for the demo logins
//
// What it does: starts an embedded PostgreSQL 18 in var/devdb/ (kept between runs, port LOCAL_DB_PORT,
// default 54329), applies roles + db/schema.sql + db/seed.sql every start (all safe to repeat), loads
// db/demo-seed.sql and scripts/presentation-sample.js the first time (FAKE data), gives the demo logins a password and pre-enrolled
// two-step secret, then starts the app with the same command as `npm run dev`. Ctrl+C stops both.
//
// SAFETY: refuses to run if NODE_ENV=production or DB_HOST points anywhere but this computer. The
// demo logins and fake data exist only in the local database in var/.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn, spawnSync } = require("node:child_process");
const { Client } = require("pg");
const EmbeddedPostgres = require("embedded-postgres").default;
const { createDb } = require("../src/db/knex");
const { assertLocalOnly } = require("./lib/safety");
const { applyRoles, applySchemaAndLookups, applyDemoSeed, ROOT } = require("./lib/dbsetup");
const { provisionDemoUsers } = require("./lib/demoUsers");
const presentationSample = require("./presentation-sample");
const { createLocalStorage } = require("../src/services/photoStorage");
const { VAR_DIR, LOGINS_FILE, DB_DIR, DEMO_USERS, hex, loadState, saveState } = require("./lib/localstate");

const log = (m) => console.log(`[dev:local] ${m}`);
const rel = (p) => path.relative(ROOT, p).split(path.sep).join("/");

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

async function main() {
  // .env is optional; variables already set in the shell win over it.
  try {
    process.loadEnvFile(path.join(ROOT, ".env"));
  } catch {
    /* no .env: fine */
  }
  assertLocalOnly(process.env);

  const reset = process.argv.includes("--reset");
  const dbPort = Number(process.env.LOCAL_DB_PORT || 54329);
  const appPort = Number(process.env.PORT || 3000);
  if (!Number.isInteger(dbPort) || dbPort < 1 || dbPort > 65535) throw new Error("LOCAL_DB_PORT must be a number from 1 to 65535");

  const state = loadState();
  state.adminPassword ||= hex(16);
  state.appPassword ||= hex(16);
  state.sessionSecret ||= hex(32);
  state.mfaKey ||= hex(32);
  const envKey = /^[0-9a-fA-F]{64}$/.test(process.env.MFA_ENCRYPTION_KEY || "") ? process.env.MFA_ENCRYPTION_KEY : null;
  const mfaKeyHex = envKey || state.mfaKey;
  const sessionSecret = process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 32 ? process.env.SESSION_SECRET : state.sessionSecret;

  let demoPassword = process.env.LOCAL_DEMO_PASSWORD || "";
  const generatedPassword = !demoPassword;
  if (generatedPassword) demoPassword = state.demoPassword ||= hex(8) + "Aa1";
  if (demoPassword.length < 12) throw new Error("LOCAL_DEMO_PASSWORD must be at least 12 characters (or leave it empty to get a generated one).");

  if (reset) {
    log("--reset: deleting the local database in var/devdb/ ...");
    fs.rmSync(DB_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    delete state.demoSeeded;
    delete state.presentationSeeded;
  }
  saveState(state);

  if (!(await portFree(dbPort))) {
    throw new Error(`Port ${dbPort} is already in use (is another dev:local running?). Stop it, or set LOCAL_DB_PORT to a free port.`);
  }
  if (!(await portFree(appPort))) {
    throw new Error(`Port ${appPort} is already in use. Stop whatever uses it, or set PORT to a free port.`);
  }

  const pg = new EmbeddedPostgres({
    databaseDir: path.join(DB_DIR, "data"),
    port: dbPort,
    user: "srac_admin",
    password: state.adminPassword,
    persistent: true,
    autoRehydrateSymlinks: true,
    onLog: () => {},
    onError: (e) => process.env.DEV_LOCAL_VERBOSE && console.error(String(e)),
  });

  let pgStarted = false;
  let child = null;
  let stopping = false;
  let appDb = null;

  async function shutdown(code = 0) {
    if (stopping) return;
    stopping = true;
    console.log("");
    log("stopping the app and the local database ...");
    if (child && child.exitCode === null) {
      if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      else {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          child.kill("SIGTERM");
        }
      }
    }
    try {
      await appDb?.destroy();
    } catch {
      /* ignore */
    }
    if (pgStarted) {
      try {
        await pg.stop();
      } catch {
        /* already stopped (Ctrl+C can reach it first) */
      }
    }
    process.exit(code);
  }
  for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"]) process.on(sig, () => shutdown(0));

  try {
    if (!fs.existsSync(path.join(DB_DIR, "data", "PG_VERSION"))) {
      log("first run: creating the local PostgreSQL 18 database (this takes a minute) ...");
      fs.mkdirSync(DB_DIR, { recursive: true });
      await pg.initialise();
    }
    log(`starting PostgreSQL on 127.0.0.1:${dbPort} ...`);
    await pg.start();
    pgStarted = true;

    const conn = (database) => new Client({ host: "127.0.0.1", port: dbPort, user: "srac_admin", password: state.adminPassword, database });
    const boot = conn("postgres");
    await boot.connect();
    try {
      const has = await boot.query("SELECT 1 FROM pg_database WHERE datname = 'srac'");
      if (!has.rowCount) await boot.query("CREATE DATABASE srac");
    } finally {
      await boot.end();
    }

    const admin = conn("srac");
    await admin.connect();
    try {
      await applyRoles(admin, state.appPassword);
      await applySchemaAndLookups(admin);
      if (!state.demoSeeded) {
        log("loading FAKE demo data (db/demo-seed.sql) ...");
        await applyDemoSeed(admin);
        state.demoSeeded = new Date().toISOString();
        saveState(state);
      }
    } finally {
      await admin.end();
    }

    // Demo logins: set password + pre-enrolled two-step secret, as srac_admin.
    const adminDb = createDb({ db: { host: "127.0.0.1", port: dbPort, database: "srac", user: "srac_admin", password: state.adminPassword, ssl: false } });
    try {
      await provisionDemoUsers({ db: adminDb, password: demoPassword, mfaKey: Buffer.from(mfaKeyHex, "hex"), state });
      // The presentation sample (branded businesses, stories with photos, yearly spending), once.
      if (!state.presentationSeeded) {
        log("loading the FAKE presentation sample (scripts/presentation-sample.js) ...");
        const storage = createLocalStorage({ dir: process.env.PHOTOS_LOCAL_DIR || path.join(ROOT, "var", "photos") });
        try {
          await presentationSample.load(adminDb, { storage });
        } catch (err) {
          log(`presentation sample skipped: ${err.message}`);
        }
        state.presentationSeeded = new Date().toISOString();
      }
    } finally {
      await adminDb.destroy();
    }
    saveState(state);

    fs.mkdirSync(VAR_DIR, { recursive: true });
    fs.writeFileSync(
      LOGINS_FILE,
      [
        "LOCAL DEMO LOGINS (your own computer only; this file is ignored by Git).",
        "",
        ...DEMO_USERS.map((u) => `${u.email}   role: ${u.role}`),
        "",
        generatedPassword ? `Password for all of them: ${demoPassword}` : "Password for all of them: the LOCAL_DEMO_PASSWORD from your .env",
        "Two-step code: run  npm run dev:code",
        "Or skip both: http://localhost:3000/dev/sign-in (one-click test sign in, local only)",
        "",
      ].join("\n"),
      { mode: 0o600 }
    );

    log(`database ready. Demo logins: ${DEMO_USERS.map((u) => u.email).join(", ")}`);
    log(generatedPassword ? `Password: see ${rel(LOGINS_FILE)}` : "Password: your LOCAL_DEMO_PASSWORD from .env");
    log("Two-step code for sign in: npm run dev:code (in a second terminal)");
    log(`Starting the app at http://localhost:${appPort} (Ctrl+C stops everything) ...`);

    // Same as `npm run dev`; the database settings point at the local server.
    child = spawn(process.execPath, ["--watch", "server.js"], {
      cwd: ROOT,
      stdio: "inherit",
      detached: process.platform !== "win32",
      env: {
        ...process.env,
        NODE_ENV: "development",
        PORT: String(appPort),
        DB_HOST: "127.0.0.1",
        DB_PORT: String(dbPort),
        DB_NAME: "srac",
        DB_USER: "srac_app",
        DB_PASSWORD: state.appPassword,
        DB_SSL: "false",
        SESSION_SECRET: sessionSecret,
        MFA_ENCRYPTION_KEY: mfaKeyHex,
        PHOTOS_BUCKET: "", // photos go to var/photos, never to S3
        EMAIL_ENABLED: "false", // mail is only printed as a masked line
        DEV_LOGIN_BYPASS: "1", // one-click test sign in at /dev/sign-in (src/routes/devLogin.js)
      },
    });
    child.on("exit", (code) => shutdown(code || 0));
  } catch (err) {
    console.error(`[dev:local] ${err.message}`);
    await shutdown(1);
  }
}

main().catch((err) => {
  console.error(`[dev:local] ${err.message}`);
  process.exit(1);
});
