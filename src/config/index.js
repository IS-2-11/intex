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

  // ---- staff sign-in: key that encrypts the MFA (TOTP) secrets stored in the database ----
  // Preferred: MFA_ENCRYPTION_KEY (64 hex characters = 32 bytes). If it is not set, the key is
  // derived from SESSION_SECRET with HKDF-SHA256 (info "srca-mfa-v1"), so no extra setting is
  // needed. Trade-off: rotating SESSION_SECRET then makes every stored MFA secret unreadable
  // (admins must reset MFA), so production should set MFA_ENCRYPTION_KEY separately.
  let mfaKey;
  if (env.MFA_ENCRYPTION_KEY) {
    if (!/^[0-9a-fA-F]{64}$/.test(env.MFA_ENCRYPTION_KEY)) problems.push("MFA_ENCRYPTION_KEY must be exactly 64 hex characters");
    else mfaKey = Buffer.from(env.MFA_ENCRYPTION_KEY, "hex");
  } else if (sessionSecret) {
    mfaKey = Buffer.from(crypto.hkdfSync("sha256", sessionSecret, Buffer.alloc(0), "srca-mfa-v1", 32));
  }

  // ---- email (E-01) ----
  // EMAIL_ENABLED=true sends through SMTP when SMTP_USER + SMTP_PASS are both set (e.g., Gmail
  // App Password for live demo delivery to arbitrary judges/visitors without waiting on an AWS SES
  // Support case), or Amazon SES in production (instance role, no keys) otherwise. Development and
  // tests use the log transport. EMAIL_FROM stays the SES address; SMTP_FROM defaults to the SMTP
  // sender so Gmail SPF/DKIM/DMARC align cleanly.
  const emailEnabled = String(env.EMAIL_ENABLED || "false").toLowerCase() === "true";
  const emailAddr = (name) => {
    const v = (env[name] || "").trim();
    if (v && !/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(v)) problems.push(`${name} must be a single email address`);
    return v;
  };
  const emailFrom = emailAddr("EMAIL_FROM");
  const emailReplyTo = emailAddr("EMAIL_REPLY_TO");
  const staffAlertEmail = emailAddr("STAFF_ALERT_EMAIL");
  const smtpUser = emailAddr("SMTP_USER");
  const smtpPass = String(env.SMTP_PASS || "").trim();
  if (Boolean(smtpUser) !== Boolean(smtpPass)) problems.push("SMTP_USER and SMTP_PASS must both be set together");
  const smtpHost = (env.SMTP_HOST || "smtp.gmail.com").trim();
  const smtpPort = Number(env.SMTP_PORT || 465);
  if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) problems.push("SMTP_PORT must be a number from 1 to 65535");
  const smtpFrom = String(env.SMTP_FROM || (smtpUser ? `Solomon Rise & Care Association <${smtpUser}>` : "")).replace(/[\r\n]+/g, " ").trim();
  if (emailEnabled && isProduction && !emailFrom) problems.push("EMAIL_FROM is required when EMAIL_ENABLED=true");
  if (emailEnabled && isProduction && !emailReplyTo) problems.push("EMAIL_REPLY_TO is required when EMAIL_ENABLED=true (the From domain has no mailbox)");
  const hasSmtp = Boolean(smtpUser && smtpPass);
  const publicBaseUrl = (env.PUBLIC_BASE_URL || (isProduction ? "https://solomonrise.2-11.is404.net" : `http://localhost:${port}`)).replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s]+$/.test(publicBaseUrl)) problems.push("PUBLIC_BASE_URL must be an http(s) URL");

  // ---- AI triage and draft replies (Amazon Bedrock) ----
  // WHY default "off": local runs and tests must never reach AWS by accident; production opts in by
  // setting AI_PROVIDER=bedrock. "rules" = keyword rules only (no AWS). Credentials are never settings:
  // the SDK uses the instance role. WHY no "us."/"global." model ids: those are cross-Region profiles,
  // and this project may only use resources in its own Region.
  // Production defaults to "bedrock" so turning AI on needs no Elastic Beanstalk setting change (a
  // setting changed outside CloudFormation can be undone by the next stack update, D-053). If the
  // Bedrock permission (infra/07-ai.yaml) is missing, calls fail and triage falls back to keyword rules.
  const aiProvider = (env.AI_PROVIDER || (isProduction ? "bedrock" : "off")).trim().toLowerCase();
  if (!["bedrock", "rules", "off"].includes(aiProvider)) problems.push('AI_PROVIDER must be "bedrock", "rules" or "off"');
  const aiModelId = (env.AI_MODEL_ID || "zai.glm-5").trim();
  if (/^(us|eu|apac|global)\./i.test(aiModelId)) problems.push("AI_MODEL_ID must be an in-Region model id (no cross-Region us./global. profiles)");
  const aiDailyCap = Number(env.AI_DAILY_CAP ?? 200);
  if (!Number.isInteger(aiDailyCap) || aiDailyCap < 0) problems.push("AI_DAILY_CAP must be a whole number, 0 or more");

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
    mfaKey,
    // Grader logins (scripts/create-grader-accounts.js) live on this reserved domain; see routes/auth.js.
    graderEmailDomain: String(env.GRADER_EMAIL_DOMAIN || "srca.example").trim().toLowerCase(),
    bcryptCost: 12,
    email: {
      enabled: emailEnabled,
      useSmtp: emailEnabled && isProduction && hasSmtp,
      useSes: emailEnabled && isProduction && !hasSmtp, // fallback when SMTP_USER/SMTP_PASS are not configured
      from: emailFrom || "no-reply@example.com",
      replyTo: emailReplyTo,
      staffAlertEmail,
      region: env.AWS_REGION || env.AWS_DEFAULT_REGION || "us-east-2",
      baseUrl: publicBaseUrl,
      smtp: hasSmtp ? {
        host: smtpHost,
        port: smtpPort,
        secure: smtpPort === 465,
        user: smtpUser,
        pass: smtpPass,
        from: smtpFrom,
      } : null,
    },
    ai: {
      provider: aiProvider,
      modelId: aiModelId,
      dailyCap: aiDailyCap,
      region: env.AWS_REGION || env.AWS_DEFAULT_REGION || "us-east-2",
      timeoutMs: 30000, // GLM 5 reasons before answering; after 30 s we use keyword rules / a template
    },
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
    // Staff sign-in limits: failed attempts per visitor address, and per account (so one account
    // can't be guessed at from many addresses). The window is 15 minutes.
    loginRateLimit: { max: 10, windowMs: 15 * 60 * 1000 },
    loginAccountRateLimit: { max: 5, windowMs: 15 * 60 * 1000 },
    sessionIdleMs: 30 * 60 * 1000,
    sessionAbsoluteMs: 12 * 60 * 60 * 1000,
    // Field app photos. PHOTOS_BUCKET set -> private S3 bucket via the instance role (no keys).
    // Not set -> local folder in development/tests; in production uploads answer 503 (see photoStorage.js).
    photos: {
      bucket: env.PHOTOS_BUCKET || "",
      region: env.AWS_REGION || env.AWS_DEFAULT_REGION || "us-east-2",
      localDir: env.PHOTOS_LOCAL_DIR || path.join(__dirname, "..", "..", "var", "photos"),
    },
    geocode: {
      enabled: !isTest && String(env.GEOCODE_ENABLED || "true").toLowerCase() !== "false",
      userAgent: env.GEOCODE_USER_AGENT || "SRC-INTEX-student-project",
    },
  };
}

module.exports = { loadConfig };
