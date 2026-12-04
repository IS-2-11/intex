// Creates (or resets) one test login per role for the INTEX graders: admin, editor, viewer, field.
//
//   GRADER_PASSWORD='a long passphrase' node scripts/create-grader-accounts.js
//
// Reads DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD/DB_SSL like the app does, and it MUST also
// get the same MFA_ENCRYPTION_KEY (or SESSION_SECRET) as the running app: the MFA keys are
// encrypted with it, and a different key would make every grader code fail. GRADER_PASSWORD is
// asked for (hidden) if it isn't set. GRADER_EMAIL_DOMAIN changes the email domain (default
// srca.example, a reserved domain that can never be a real inbox).
//
// Why pre-enrolled MFA instead of letting graders skip it: every staff account needs two-step
// sign in, and test accounts should prove that, not be the exception. Normally the first person
// to scan the QR code "owns" the account, which would lock out every other TA. Here the script
// makes the key itself and prints it ONCE, so any number of TAs can add the same key to their own
// authenticator app. Each account gets its own key, so one leaked key exposes one account.
//
// The password and keys are printed to this terminal only. They are never written to a file, the
// repo or the logs; audit_log records that the accounts were reset, never the values. Running it
// again gives every grader account a new password and new keys (old ones stop working).
//
// --no-mfa (team decision 12-03, D-069): makes the same 4 logins WITHOUT two-step sign in, password only,
// so TAs/judges (or a grading AI agent) can sign in with no authenticator app. src/routes/auth.js lets ONLY
// these 4 addresses on GRADER_EMAIL_DOMAIN skip the code step, and only while their MFA is off.
// Use a long, unique password and send it privately (email to the TAs), never in the repo or slides.
// --disable switches all 4 accounts off (is_active=false, sessions ended) after grading.
//
//   GRADER_PASSWORD='a long passphrase' node scripts/create-grader-accounts.js --no-mfa
//   node scripts/create-grader-accounts.js --disable
"use strict";

const readline = require("node:readline");
const { generateSecret } = require("otplib");
const { loadConfig } = require("../src/config");
const { createDb } = require("../src/db/knex");
const { createPasswords, checkPassword } = require("../src/services/passwords");
const { createMfa } = require("../src/services/mfa");
const { normalizeEmail, EMAIL_RE } = require("../src/services/users");
const { audit } = require("../src/services/audit");

const ROLES = ["admin", "editor", "viewer", "field"];

function graderAccounts(domain = "srca.example") {
  return ROLES.map((role) => ({
    role,
    email: normalizeEmail(`grader-${role}@${domain}`),
    firstName: "Grader",
    lastName: role[0].toUpperCase() + role.slice(1),
  }));
}

// Creates each account, or resets it if it already exists. Returns
// [{ role, email, userId, secret, otpauthUri }] so the caller can show the keys once.
async function createGraderAccounts({ db, mfaKey, password, domain = "srca.example", cost = 12, withMfa = true }) {
  if (withMfa && (!mfaKey || mfaKey.length !== 32)) throw new Error("The MFA key is missing. Set the same MFA_ENCRYPTION_KEY (or SESSION_SECRET) the app uses.");
  const accounts = graderAccounts(domain);
  if (!accounts.every((a) => EMAIL_RE.test(a.email))) throw new Error("GRADER_EMAIL_DOMAIN doesn't make valid email addresses.");
  for (const a of accounts) {
    const problem = checkPassword(password, { email: a.email });
    if (problem) throw new Error(problem);
  }
  const passwords = createPasswords({ cost });
  const mfa = withMfa ? createMfa({ key: mfaKey, db: null }) : null; // only encrypt/otpauthUri are used here
  const hash = await passwords.hash(password);
  const roles = Object.fromEntries((await db("role").select("role_id", "role_name")).map((r) => [r.role_name, r.role_id]));
  for (const role of ROLES) if (!roles[role]) throw new Error(`The ${role} role is missing. Has db/seed.sql been applied?`);

  // All four or none, so a failure halfway can't leave a mix of old and new keys.
  return db.transaction(async (trx) => {
    const out = [];
    for (const a of accounts) {
      const existing = await trx("staff_user").whereRaw("lower(email) = ?", [a.email]).first("user_id");
      let userId;
      if (existing) {
        userId = existing.user_id;
        await trx("staff_user").where({ user_id: userId }).update({ first_name: a.firstName, last_name: a.lastName, role_id: roles[a.role], password_hash: hash, is_active: true });
      } else {
        // Inserted with MFA off first: the encrypted key is bound to the user id, which we only
        // know after the insert.
        [{ user_id: userId }] = await trx("staff_user")
          .insert({ email: a.email, first_name: a.firstName, last_name: a.lastName, role_id: roles[a.role], password_hash: hash, is_active: true })
          .returning("user_id");
      }
      // --no-mfa: clear any old key so the account is password only (auth.js only exempts these 4 addresses).
      const secret = withMfa ? generateSecret() : null;
      await trx("staff_user").where({ user_id: userId }).update(withMfa ? { mfa_secret: mfa.encrypt(secret, userId), mfa_enabled: true } : { mfa_secret: null, mfa_enabled: false });
      // Old sessions end, so a reset really locks out anyone using the previous password.
      await trx("session").whereRaw("sess->>'userId' = ?", [String(userId)]).del();
      await audit(trx, { userId: null, action: existing ? "update" : "create", recordId: userId, details: { event: "grader_account_reset", role: a.role, mfa: withMfa } });
      out.push({ role: a.role, email: a.email, userId, secret, otpauthUri: withMfa ? mfa.otpauthUri(secret, a.email) : null });
    }
    return out;
  });
}

// Switches all 4 grader logins off after grading and ends their sessions. Returns how many were changed.
async function disableGraderAccounts({ db, domain = "srca.example" }) {
  const emails = graderAccounts(domain).map((a) => a.email);
  return db.transaction(async (trx) => {
    const users = await trx("staff_user").whereIn(trx.raw("lower(email)"), emails).select("user_id");
    for (const u of users) {
      await trx("staff_user").where({ user_id: u.user_id }).update({ is_active: false });
      await trx("session").whereRaw("sess->>'userId' = ?", [String(u.user_id)]).del();
      await audit(trx, { userId: null, action: "update", recordId: u.user_id, details: { event: "grader_account_disabled" } });
    }
    return users.length;
  });
}

// Asks a question with the typed characters hidden.
function askHidden(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return new Promise((resolve) => {
    process.stdout.write(question);
    rl._writeToOutput = () => {};
    rl.question("", (a) => {
      rl.close();
      process.stdout.write("\n");
      resolve(a);
    });
  });
}

async function main() {
  const env = process.env;
  const args = process.argv.slice(2);
  const withMfa = !args.includes("--no-mfa");
  const domain = env.GRADER_EMAIL_DOMAIN || "srca.example";
  if (args.includes("--disable")) {
    const config = loadConfig({ ...env, SESSION_SECRET: env.SESSION_SECRET || "x".repeat(32) });
    const db = createDb(config);
    try { console.log(`Grader accounts switched off: ${await disableGraderAccounts({ db, domain })}`); } finally { await db.destroy(); }
    return;
  }
  if (withMfa && !env.MFA_ENCRYPTION_KEY && !env.SESSION_SECRET) {
    throw new Error("Set MFA_ENCRYPTION_KEY (or SESSION_SECRET) to the SAME value the app uses, or the MFA codes won't work.");
  }
  // SESSION_SECRET is only needed here to derive the MFA key when MFA_ENCRYPTION_KEY is not set
  // (checked above), so a placeholder is fine otherwise.
  const config = loadConfig({ ...env, SESSION_SECRET: env.SESSION_SECRET || "x".repeat(32) });
  const db = createDb(config);
  try {
    const password = env.GRADER_PASSWORD || (await askHidden("Password for all 4 grader accounts (12+ characters, hidden): "));
    const rows = await createGraderAccounts({ db, mfaKey: config.mfaKey, password, domain, withMfa });
    if (!withMfa) {
      console.log("\nGrader accounts are ready WITHOUT two-step sign in (password only). Send them privately to the TAs:\n");
      for (const r of rows) console.log(`${r.role.padEnd(6)}  ${r.email}`);
      console.log("\nAll four use the password you just typed. After grading: node scripts/create-grader-accounts.js --disable");
      return;
    }
    console.log("\nGrader accounts are ready. Copy this into the submission now; it is not saved anywhere.");
    console.log("Each TA adds the key to their own authenticator app (\"enter a setup key\", time based).");
    console.log("If two TAs sign in to the same account within the same 30 seconds, the second waits for the next code.\n");
    for (const r of rows) {
      console.log(`${r.role.padEnd(6)}  ${r.email}`);
      console.log(`        MFA key:   ${r.secret.match(/.{1,4}/g).join(" ")}`);
      console.log(`        Setup link: ${r.otpauthUri}\n`);
    }
    console.log("All four use the password you just typed.");
  } finally {
    await db.destroy();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Could not create the grader accounts: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { createGraderAccounts, disableGraderAccounts, graderAccounts };
