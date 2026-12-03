// Integration tests for the CRM (inquiry management): business-day counting for the 5-day
// overdue flag, assigning an owner (and the notification email), notes, additional contacts,
// filters, and the admin-only, audited CSV export. Signs in through the real login + MFA flow
// using otplib to generate valid codes.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { generateSync, generateSecret } = require("otplib");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp, extractToken } = require("./helpers/app");
const { createPasswords } = require("../src/services/passwords");
const { createMfa } = require("../src/services/mfa");
const { saveInquiry, getFormLookups } = require("../src/services/inquiries");
const { businessDaysBetween, isOverdueInquiry } = require("../src/services/businessDays");

let testDb;
let ctx;
let sentEmails = [];
let adminUser;
let editorUser;
let inquiryId;

test.before(async () => {
  testDb = await startTestDatabase();
  const transport = {
    async send(msg) {
      sentEmails.push(msg);
      return { messageId: "test-msg" };
    },
  };
  ctx = makeTestApp(testDb.env, { bcryptCost: 4, email: { enabled: true, useSes: false, from: "no-reply@example.test", replyTo: "team@example.test", staffAlertEmail: "", region: "us-east-2", baseUrl: "http://localhost" } }, { transport });
  const passwords = createPasswords({ cost: 4 });
  const mfa = createMfa({ key: ctx.config.mfaKey, db: ctx.db });

  const mkUser = async (email, roleName, first) => {
    const role = await ctx.db("role").where({ role_name: roleName }).first("role_id");
    const secret = generateSecret();
    const [u] = await ctx.db("staff_user").insert({
      email, first_name: first, last_name: "Staff", role_id: role.role_id,
      password_hash: await passwords.hash("a long passphrase 123"), mfa_enabled: true,
    }).returning("user_id");
    await ctx.db("staff_user").where({ user_id: u.user_id }).update({ mfa_secret: mfa.encrypt(secret, u.user_id) });
    return { userId: u.user_id, email, password: "a long passphrase 123", secret };
  };

  adminUser = await mkUser("crm-admin@example.test", "admin", "Ada");
  editorUser = await mkUser("crm-editor@example.test", "editor", "Ed");

  const lookups = await getFormLookups(ctx.db);
  const donor = lookups.inquiryTypes.find((x) => x.name === "Donor");
  const ed = lookups.pillars.find((x) => x.name === "Education");
  const sup = lookups.supportTypes[0];
  const us = lookups.countries.find((x) => x.name === "United States");

  const saved = await saveInquiry(ctx.db, {
    values: {
      inquiryTypeId: donor.id,
      firstName: "=Alex",
      lastName: "Partner",
      email: "alex@partner.test",
      phone: "",
      organization: "Test Org",
      individual: false,
      jobTitle: "",
      countryId: us.id,
      stateRegion: "",
      pillarIds: [ed.id],
      supportTypeIds: [sup.id],
      givingRangeId: null,
      universityProgram: "",
      message: "Interested in supporting literacy.",
      newsletter: false,
    },
    typeName: "Donor",
    sourcePage: "/inquire",
    isSpam: false,
  });
  inquiryId = saved.inquiryId;
  // Backdate by 10 calendar days so it is > 5 business days overdue.
  await ctx.db("inquiry").where({ inquiry_id: inquiryId }).update({ submitted_at: new Date(ctx.clock.t - 10 * 86400 * 1000) });
});

test.after(async () => {
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
});

async function signIn(creds) {
  const agent = request.agent(ctx.app);
  const lp = await agent.get("/login");
  await agent.post("/login").type("form").send({ _csrf: extractToken(lp.text), email: creds.email, password: creds.password });
  const mp = await agent.get("/mfa/verify");
  ctx.clock.t += 31000;
  const code = generateSync({ secret: creds.secret, epoch: ctx.clock.t / 1000 });
  const done = await agent.post("/mfa/verify").type("form").send({ _csrf: extractToken(mp.text), code });
  assert.equal(done.status, 303);
  return agent;
}

test("businessDaysBetween counts Mon-Fri accurately", () => {
  assert.equal(businessDaysBetween("2026-12-07T10:00:00Z", "2026-12-14T10:00:00Z"), 5); // Mon -> Mon = 5 business days
  assert.equal(businessDaysBetween("2026-12-04T10:00:00Z", "2026-12-07T10:00:00Z"), 1); // Fri -> Mon = 1 business day
  assert.equal(isOverdueInquiry({ is_spam: false, first_response_at: null, submitted_at: "2026-12-01T10:00:00Z" }, new Date("2026-12-10T10:00:00Z")), true);
  assert.equal(isOverdueInquiry({ is_spam: false, first_response_at: new Date(), submitted_at: "2026-12-01T10:00:00Z" }, new Date("2026-12-10T10:00:00Z")), false);
});

test("C-01..C-04: owner assign + notify, notes, additional contacts, filters, and admin-only audited CSV export", async () => {
  const editor = await signIn(editorUser);
  const admin = await signIn(adminUser);

  // Overdue filter catches the 10-day-old inquiry.
  const list = await editor.get("/admin/inquiries?overdue=1");
  assert.equal(list.status, 200);
  assert.match(list.text, /Overdue \(5\+ business days\)/);

  const detail = await editor.get(`/admin/inquiries/${inquiryId}`);
  const csrf = extractToken(detail.text);

  sentEmails = [];
  const assign = await editor.post(`/admin/inquiries/${inquiryId}/owner`).type("form").send({ _csrf: csrf, owner_user_id: String(editorUser.userId) });
  assert.equal(assign.status, 200);
  assert.match(assign.text, /Owner assigned and notified/);
  await ctx.app.locals.mailer.idle();
  assert.ok(sentEmails.some((m) => m.to === editorUser.email && /assigned to you/.test(m.subject)));

  const note = await editor.post(`/admin/inquiries/${inquiryId}/notes`).type("form").send({ _csrf: csrf, note_text: "Called Alex, scheduled follow-up." });
  assert.equal(note.status, 200);
  assert.match(note.text, /Called Alex, scheduled follow-up\./);

  const addl = await editor.post(`/admin/inquiries/${inquiryId}/contacts`).type("form").send({
    _csrf: csrf, first_name: "Sam", last_name: "Finance", email: "sam@partner.test", role_title: "CFO",
  });
  assert.equal(addl.status, 200);
  assert.match(addl.text, /Sam Finance/);

  // Filter by owner + pillar works.
  const edPillar = await ctx.db("pillar").where({ slug: "education" }).first("pillar_id");
  const filtered = await editor.get(`/admin/inquiries?owner=${editorUser.userId}&pillar=${edPillar.pillar_id}`);
  assert.equal(filtered.status, 200);
  assert.match(filtered.text, /=Alex Partner/);

  // CSV export is admin-only, neutralizes leading '=', and logs export in audit_log.
  const editorExport = await editor.get("/admin/inquiries/export.csv");
  assert.equal(editorExport.status, 403);

  const adminExport = await admin.get("/admin/inquiries/export.csv?overdue=1");
  assert.equal(adminExport.status, 200);
  assert.match(adminExport.headers["content-type"], /text\/csv/);
  assert.match(adminExport.text, /"'=Alex"/); // formula injection neutralized

  const exportAudit = await ctx.db("audit_log").where({ action: "export", table_name: "inquiry" }).first();
  assert.ok(exportAudit);
});
