// Gives the four demo staff rows (created inactive by db/demo-seed.sql) a real password and a
// pre-enrolled two-step (TOTP) secret, then activates them. LOCAL DATABASE ONLY.
"use strict";

const { generateSecret } = require("otplib");
const { createPasswords } = require("../../src/services/passwords");
const { createMfa } = require("../../src/services/mfa");
const { DEMO_USERS } = require("./localstate");

// db: Knex connection (as srac_admin). state.mfaSecrets is filled in for any user that has none.
async function provisionDemoUsers({ db, password, mfaKey, state }) {
  const passwords = createPasswords({ cost: 12 });
  const mfa = createMfa({ key: mfaKey, db: null });
  state.mfaSecrets ||= {};
  for (const u of DEMO_USERS) {
    let row = await db("staff_user").whereRaw("lower(email) = ?", [u.email]).first("user_id", "password_hash");
    if (!row && u.firstName) {
      // Added after the demo seed first ran (for example the second admin), so create it here.
      const role = await db("role").where({ role_name: u.role }).first("role_id");
      [row] = await db("staff_user").insert({
        email: u.email, first_name: u.firstName, last_name: u.lastName, role_id: role.role_id, password_hash: "!demo-no-login", is_active: false,
      }).returning(["user_id", "password_hash"]);
    }
    if (!row) throw new Error(`Demo user ${u.email} is missing. Has db/demo-seed.sql been applied?`);
    state.mfaSecrets[u.email] ||= generateSecret();
    // Re-hash only when the password changed (bcrypt is slow on purpose).
    const same = row.password_hash && row.password_hash.startsWith("$2") && (await passwords.verify(password, row.password_hash));
    const update = {
      is_active: true,
      mfa_enabled: true,
      // Encrypted again on every start so a changed SESSION_SECRET / MFA_ENCRYPTION_KEY can't break sign-in.
      mfa_secret: mfa.encrypt(state.mfaSecrets[u.email], row.user_id),
    };
    if (!same) update.password_hash = await passwords.hash(password);
    await db("staff_user").where({ user_id: row.user_id }).update(update);
  }
}

module.exports = { provisionDemoUsers };
