// Reads every setting from environment variables (Elastic Beanstalk sets them in production; a local
// .env file can be loaded with `npm run dev`). Nothing secret is ever written in code.
//
// WHY it fails fast: a half-configured production app would start, pass the load balancer's
// liveness check and then fail on the first request. Refusing to start makes Beanstalk roll the
// release back instead.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

function loadConfig(env = process.env) {
  const nodeEnv = env.NODE_ENV || "development";
  const isProduction = nodeEnv === "production";
  const isTest = nodeEnv === "test";
  const problems = [];

  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push("PORT must be a number from 1 to 65535");

  // ---- database ----
  const dbSsl = String(env.DB_SSL || "false").toLowerCase() === "true";
  const dbPort = Number(env.DB_PORT || 5432);
  if (!Number.isInteger(dbPort) || dbPort < 1 || dbPort > 65535) problems.push("DB_PORT must be a number from 1 to 65535");
  if (isProduction) {
    for (const name of ["DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASSWORD"]) {
      if (!env[name]) problems.push(`${name} is required in production`);
    }
    // Production must use TLS that checks the RDS certificate; an unencrypted link is never OK there.
    if (!dbSsl) problems.push("DB_SSL must be true in production");
  }

  // ---- secret used to sign the form (CSRF) token; later also the login session ----
  let sessionSecret = env.SESSION_SECRET;
  if (isProduction) {
    if (!sessionSecret || sessionSecret.length < 32) {
      problems.push("SESSION_SECRET is required in production (at least 32 random characters)");
    }
  } else if (!sessionSecret) {
    // Development and tests: a random per-process secret is fine (tokens just stop working on restart).
    sessionSecret = crypto.randomBytes(32).toString("hex");
  }

  // The app sits behind a load balancer and nginx. To rate-limit by the real visitor address we
  // must trust exactly that many proxy hops, no more (more = visitors could fake their address).
  const trustProxyHops = Number(env.TRUST_PROXY_HOPS ?? (isProduction ? 2 : 0));
  if (!Number.isInteger(trustProxyHops) || trustProxyHops < 0 || trustProxyHops > 5) problems.push("TRUST_PROXY_HOPS must be 0 to 5");

  if (problems.length) {
    // Only setting NAMES and rules are printed, never values.
    throw new Error(`Configuration problem:\n - ${problems.join("\n - ")}`);
  }

  let dbCa;
  if (dbSsl) {
    // Public AWS RDS certificate bundle for us-east-2, committed in the repo (certificates only).
    dbCa = fs.readFileSync(path.join(__dirname, "..", "..", "db", "certs", "rds-us-east-2-bundle.pem"), "utf8");
  }

  return {
    nodeEnv,
    isProduction,
    isTest,
    port,
    sessionSecret,
    trustProxyHops,
    db: {
      host: env.DB_HOST || "localhost",
      port: dbPort,
      database: env.DB_NAME || "srac",
      user: env.DB_USER || "srac_app",
      password: env.DB_PASSWORD || "",
      // rejectUnauthorized stays true: the app must verify the database's certificate, so a
      // machine pretending to be the database can't read the password or the data.
      ssl: dbSsl ? { ca: dbCa, rejectUnauthorized: true } : false,
    },
    // Tunable limits (defaults match the plan: 5 inquiries per visitor per hour, 3 s minimum fill time).
    inquiryRateLimit: { max: 5, windowMs: 60 * 60 * 1000 },
    inquiryMinFillMs: 3000,
    // Field app photos. PHOTOS_BUCKET set -> private S3 bucket via the instance role (no keys).
    // Not set -> local folder in development/tests; in production uploads answer 503 (see photoStorage.js).
    photos: {
      bucket: env.PHOTOS_BUCKET || "",
      region: env.AWS_REGION || env.AWS_DEFAULT_REGION || "us-east-2",
      localDir: env.PHOTOS_LOCAL_DIR || path.join(__dirname, "..", "..", "var", "photos"),
    },
  };
}

module.exports = { loadConfig };
