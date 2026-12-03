"use strict";

// scripts/crm-sample.js: loads sample CRM records as the app role, refuses a second load, and
// `remove` deletes exactly those records (demo data and other contacts are left alone).

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp } = require("./helpers/app");
const { createCrm } = require("../src/services/crm");
const { load, remove, countSample } = require("../scripts/crm-sample");

let testDb;
let ctx;

test.before(async () => {
  testDb = await startTestDatabase({ demo: true });
  ctx = makeTestApp(testDb.env, { bcryptCost: 4 });
  const roles = Object.fromEntries((await ctx.db("role").select("role_name", "role_id")).map((r) => [r.role_name, r.role_id]));
  await ctx.db("staff_user").insert([
    { email: "sample-admin@example.test", first_name: "Ada", last_name: "Admin", role_id: roles.admin, password_hash: "x" },
    { email: "sample-editor@example.test", first_name: "Eli", last_name: "Editor", role_id: roles.editor, password_hash: "x" },
    { email: "sample-viewer@example.test", first_name: "Vic", last_name: "Viewer", role_id: roles.viewer, password_hash: "x" },
  ]);
});

test.after(async () => {
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
});

test("load adds the sample CRM records once, owned by admin/editor staff", async () => {
  const db = ctx.db;
  const result = await load(db);
  assert.deepEqual(
    { organizations: result.organizations, contacts: result.contacts, inquiries: result.inquiries, additionalContacts: result.additionalContacts, staffUsed: result.staffUsed },
    { organizations: 15, contacts: 30, inquiries: 34, additionalContacts: 6, staffUsed: 2 },
  );
  assert.ok(result.notes > 0);
  await assert.rejects(load(db), /already loaded/);

  const nonSample = await db("contact").whereRaw("lower(email) NOT LIKE '%+sample@example.com'").count({ n: "*" }).first();
  const emails = await db("contact").whereRaw("lower(email) LIKE '%+sample@example.com'").pluck("email");
  assert.equal(emails.length, 30);
  assert.ok(emails.every((e) => e.endsWith("+sample@example.com")));
  assert.ok(Number(nonSample.n) >= 1, "demo contacts are still there");

  const viewerOwned = await db("contact as c").join("staff_user as u", "u.user_id", "c.owner_user_id")
    .where("u.email", "sample-viewer@example.test").count({ n: "*" }).first();
  assert.equal(Number(viewerOwned.n), 0);
  const publicPartners = await db("organization").where({ is_public_partner: true, org_name: "Harbor Light Foundation" }).count({ n: "*" }).first();
  assert.equal(Number(publicPartners.n), 0);

  const crm = createCrm({ db });
  const spam = await crm.listInquiries({ status: "spam" });
  assert.equal(spam.total ?? spam.rows.length, 3);
});

test("remove deletes only the sample records, and they can be loaded again", async () => {
  const db = ctx.db;
  const before = Number((await db("contact").whereRaw("lower(email) NOT LIKE '%+sample@example.com'").count({ n: "*" }).first()).n);
  const removed = await remove(db);
  assert.equal(removed.contacts, 30);
  assert.equal(removed.inquiries, 34);
  assert.deepEqual(await countSample(db), { organizations: 0, contacts: 0, inquiries: 0, notes: 0, additionalContacts: 0 });
  const after = Number((await db("contact").count({ n: "*" }).first()).n);
  assert.equal(after, before);

  const again = await load(db);
  assert.equal(again.contacts, 30);
});
