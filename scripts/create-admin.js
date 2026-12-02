// Creates the first admin (or another one if all admins are locked out).
//
//   ADMIN_EMAIL=you@example.org ADMIN_FIRST_NAME=Pat ADMIN_LAST_NAME=Lee node scripts/create-admin.js
//
// Reads DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD/DB_SSL like the app does (DB_SSL=true uses the
// RDS certificate in db/certs). Anything not given as an environment variable is asked for.
// ADMIN_PASSWORD may be given too (otherwise it is typed, hidden). The password is never printed.
// Refuses if the email already exists. The new admin sets up two-step sign in at first login.
"use strict";

const readline = require("node:readline");
const { loadConfig } = require("../src/config");
const { createDb } = require("../src/db/knex");
const { createPasswords, checkPassword } = require("../src/services/passwords");
const { createUsers, normalizeEmail, EMAIL_RE } = require("../src/services/users");
const { audit } = require("../src/services/audit");

async function createAdmin({ db, email, firstName, lastName, password, cost = 12 }) {
  const e = normalizeEmail(email);
  if (!EMAIL_RE.test(e)) throw new Error("Enter a valid email address.");
  if (!firstName?.trim() || !lastName?.trim()) throw new Error("First and last name are required.");
  const problem = checkPassword(password, { email: e });
  if (problem) throw new Error(problem);
  const passwords = createPasswords({ cost });
  const users = createUsers({ db, passwords });
  if (await users.findByEmail(e)) throw new Error("A user with that email already exists. Nothing was changed.");
  const role = await db("role").where({ role_name: "admin" }).first();
  if (!role) throw new Error("The admin role is missing. Has db/seed.sql been applied?");
  const hash = await passwords.hash(password);
  return db.transaction(async (trx) => {
    const [row] = await trx("staff_user").insert({ email: e, first_name: firstName.trim(), last_name: lastName.trim(), role_id: role.role_id, password_hash: hash }).returning("user_id");
    await audit(trx, { userId: null, action: "create", recordId: row.user_id, details: { event: "admin_bootstrap" } });
    return row.user_id;
  });
}

// Asks a question; when `hidden`, typed characters are not echoed.
function ask(rl, question, hidden = false) {
  return new Promise((resolve) => {
    if (hidden) {
      process.stdout.write(question);
      rl._writeToOutput = () => {};
      rl.question("", (a) => {
        rl._writeToOutput = readline.Interface.prototype._writeToOutput;
        process.stdout.write("\n");
        resolve(a);
      });
    } else rl.question(question, resolve);
  });
}

async function main() {
  const env = process.env;
  const config = loadConfig({ ...env, SESSION_SECRET: env.SESSION_SECRET || "x".repeat(32) });
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const db = createDb(config);
  try {
    const email = env.ADMIN_EMAIL || (await ask(rl, "Admin email: "));
    const firstName = env.ADMIN_FIRST_NAME || (await ask(rl, "First name: "));
    const lastName = env.ADMIN_LAST_NAME || (await ask(rl, "Last name: "));
    const password = env.ADMIN_PASSWORD || (await ask(rl, "Password (12+ characters, hidden): ", true));
    const id = await createAdmin({ db, email, firstName, lastName, password });
    console.log(`Admin created (user id ${id}). They will set up two-step sign in at first sign in.`);
  } finally {
    rl.close();
    await db.destroy();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Could not create the admin: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { createAdmin };
