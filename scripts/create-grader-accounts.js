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
async function createGraderAccounts({ db, mfaKey, password, domain = "srca.example", cost = 12 }) {
  if (!mfaKey || mfaKey.length !== 32) throw new Error("The MFA key is missing. Set the same MFA_ENCRYPTION_KEY (or SESSION_SECRET) the app uses.");
  const accounts = graderAccounts(domain);
  if (!accounts.every((a) => EMAIL_RE.test(a.email))) throw new Error("GRADER_EMAIL_DOMAIN doesn't make valid email addresses.");
  for (const a of accounts) {
    const problem = checkPassword(password, { email: a.email });
    if (problem) throw new Error(problem);
  }
  const passwords = createPasswords({ cost });
  const mfa = createMfa({ key: mfaKey, db: null }); // only encrypt/otpauthUri are used here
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
      const secret = generateSecret();
      await trx("staff_user").where({ user_id: userId }).update({ mfa_secret: mfa.encrypt(secret, userId), mfa_enabled: true });
      // Old sessions end, so a reset really locks out anyone using the previous password.
      await trx("session").whereRaw("sess->>'userId' = ?", [String(userId)]).del();
      await audit(trx, { userId: null, action: existing ? "update" : "create", recordId: userId, details: { event: "grader_account_reset", role: a.role } });
      out.push({ role: a.role, email: a.email, userId, secret, otpauthUri: mfa.otpauthUri(secret, a.email) });
    }
    return out;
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
  if (!env.MFA_ENCRYPTION_KEY && !env.SESSION_SECRET) {
    throw new Error("Set MFA_ENCRYPTION_KEY (or SESSION_SECRET) to the SAME value the app uses, or the MFA codes won't work.");
  }
  // SESSION_SECRET is only needed here to derive the MFA key when MFA_ENCRYPTION_KEY is not set
  // (checked above), so a placeholder is fine otherwise.
  const config = loadConfig({ ...env, SESSION_SECRET: env.SESSION_SECRET || "x".repeat(32) });
  const db = createDb(config);
  try {
    const password = env.GRADER_PASSWORD || (await askHidden("Password for all 4 grader accounts (12+ characters, hidden): "));
    const rows = await createGraderAccounts({ db, mfaKey: config.mfaKey, password, domain: env.GRADER_EMAIL_DOMAIN || "srca.example" });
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

module.exports = { createGraderAccounts, graderAccounts };
