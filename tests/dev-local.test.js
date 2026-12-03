// Local demo setup (`npm run dev:local`): the safety refusal, and that db/demo-seed.sql loads cleanly
// on top of schema + lookups, twice (idempotent), and that the demo logins can be provisioned.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { generateSync } = require("otplib");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp } = require("./helpers/app");
const { assertLocalOnly } = require("../scripts/lib/safety");
const { provisionDemoUsers } = require("../scripts/lib/demoUsers");
const { createMfa } = require("../src/services/mfa");
const { createPasswords } = require("../src/services/passwords");

test("dev:local refuses production and non-local databases", () => {
  assert.throws(() => assertLocalOnly({ NODE_ENV: "production" }), /production/);
  assert.throws(() => assertLocalOnly({ NODE_ENV: "development", DB_HOST: "srac.abc123.us-east-2.rds.amazonaws.com" }), /not this computer/);
  assert.throws(() => assertLocalOnly({ DB_HOST: "10.0.0.5" }), /not this computer/);
  // These are fine.
  assert.doesNotThrow(() => assertLocalOnly({}));
  assert.doesNotThrow(() => assertLocalOnly({ NODE_ENV: "development", DB_HOST: "localhost" }));
  assert.doesNotThrow(() => assertLocalOnly({ DB_HOST: "127.0.0.1" }));
});

test("demo seed loads on schema + lookups, is repeatable, and demo logins work", async () => {
  const testDb = await startTestDatabase({ demo: true });
  const { db } = makeTestApp(testDb.env);
  try {
    const count = async (table, where = {}) => Number((await db(table).where(where).count({ n: "*" }).first()).n);
    const snapshot = async () => ({
      program: await count("program"), entry: await count("field_entry"), metric: await count("entry_metric"),
      contact: await count("contact"), inquiry: await count("inquiry"), story: await count("story"), team: await count("team_member"), staff: await count("staff_user"),
      consent: await count("consent"), storyConsent: await count("story_consent"),
    });

    const first = await snapshot();
    assert.equal(first.program, 8);
    assert.equal(first.entry, 15);
    assert.ok(first.metric >= 20);
    assert.ok(first.contact >= 5 && first.inquiry >= 5);
    assert.equal(first.story, 2);
    assert.equal(first.team, 6); // the six fictional About-page profiles
    assert.equal(first.staff, 4);
    // Each demo story has a demo consent, so the published one appears on its public story page.
    assert.equal(first.consent, 2);
    assert.equal(first.storyConsent, 2);
    assert.equal(await count("program", { program_type: "business" }), 3);
    // All three pillars are used; every review state appears.
    const pillars = await db("program").countDistinct({ n: "pillar_id" }).first();
    assert.equal(Number(pillars.n), 3);
    const statuses = await db("field_entry as e").join("review_status as r", "r.review_status_id", "e.review_status_id").distinct("r.status_name");
    assert.equal(statuses.length, 3);
    // Demo staff start inactive with an unusable hash.
    assert.equal(await count("staff_user", { is_active: true }), 0);

    // Running it again must not duplicate anything (uses the admin connection, like dev:local).
    const admin = await testDb.adminClient();
    try {
      await require("../scripts/lib/dbsetup").applyDemoSeed(admin);
    } finally {
      await admin.end();
    }
    assert.deepEqual(await snapshot(), first);

    // Provision the demo logins as dev:local does, then check password + TOTP really work.
    const adminConn = await testDb.adminClient();
    const key = Buffer.alloc(32, 7);
    const state = {};
    const knex = require("knex")({ client: "pg", connection: { host: adminConn.host, port: adminConn.port, user: adminConn.user, password: adminConn.password, database: "srac" } });
    try {
      await provisionDemoUsers({ db: knex, password: "demo-password-123", mfaKey: key, state });
      const row = await knex("staff_user").whereRaw("lower(email) = ?", ["field@example.com"]).first();
      assert.equal(row.is_active, true);
      assert.equal(row.mfa_enabled, true);
      assert.ok(await createPasswords({ cost: 4 }).verify("demo-password-123", row.password_hash));
      const mfa = createMfa({ key, db });
      const secret = mfa.decrypt(row.mfa_secret, row.user_id);
      assert.equal(secret, state.mfaSecrets["field@example.com"]);
      assert.ok(await mfa.verify({ secret, code: generateSync({ secret }), userId: row.user_id }));
    } finally {
      await knex.destroy();
      await adminConn.end();
    }
  } finally {
    await db.destroy();
    await testDb.stop();
  }
});
