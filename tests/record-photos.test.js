"use strict";

// Story and business photos (src/routes/recordPhotos.js + src/services/recordPhotos.js): an editor or
// admin uploads a WebP with alt text from the Records & lists edit form, it shows on /stories and on
// the business card and profile, non-WebP and missing alt text are refused, viewers and field staff
// get 403, and Remove takes it off. Real PostgreSQL, throwaway local photo folder; the "photo" is a
// tiny made-up WebP header, never a real picture of a person.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const request = require("supertest");
const { generateSync } = require("otplib");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp, extractToken } = require("./helpers/app");
const { createPasswords } = require("../src/services/passwords");
const { createLocalStorage } = require("../src/services/photoStorage");
const { webpSize } = require("../src/services/recordPhotos");

const PW = "correct horse battery staple";
let testDb, ctx, dir, admin, editor, viewer, storyId, businessId;

// A minimal extended-format ("VP8X") WebP header for an 800 x 600 image: enough for the server's checks.
function fakeWebp(width = 800, height = 600) {
  const b = Buffer.alloc(30);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(22, 4);
  b.write("WEBPVP8X", 8, "ascii");
  b.writeUInt32LE(10, 16);
  b.writeUIntLE(width - 1, 24, 3);
  b.writeUIntLE(height - 1, 27, 3);
  return b;
}

async function signIn(role) {
  const roleRow = await ctx.db("role").where({ role_name: role }).first("role_id");
  const email = `photos-${role}@example.test`;
  await ctx.db("staff_user").insert({ email, first_name: "Photo", last_name: role, role_id: roleRow.role_id, password_hash: await createPasswords({ cost: 4 }).hash(PW) });
  const agent = request.agent(ctx.app);
  const login = await agent.get("/login");
  await agent.post("/login").type("form").send({ _csrf: extractToken(login.text), email, password: PW });
  const page = await agent.get("/mfa/setup");
  const secret = page.text.match(/class="secret">([A-Z2-7 ]+)</)[1].replace(/ /g, "");
  const done = await agent.post("/mfa/setup").type("form").send({ _csrf: extractToken(page.text), code: generateSync({ secret, epoch: ctx.clock.t / 1000 }) });
  assert.equal(done.status, 303);
  return agent;
}

// Any signed-in staff page gives the staff CSRF token (the cookie is shared across /admin).
const tokenFor = async (agent) => extractToken((await agent.get("/admin/data/story")).text) || extractToken((await agent.get("/admin")).text);

const upload = (agent, token, kind, id, body, { alt = "Two people at the market stall", type = "image/webp" } = {}) => {
  const req = agent.post(`/admin/record-photos/${kind}/${id}`).set("Content-Type", type).set("X-CSRF-Token", token);
  if (alt !== null) req.set("X-Photo-Alt", encodeURIComponent(alt));
  return req.send(body);
};

test.before(async () => {
  testDb = await startTestDatabase();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "srca-record-photos-"));
  ctx = makeTestApp(testDb.env, { bcryptCost: 4, loginRateLimit: { max: 1000, windowMs: 1000 }, loginAccountRateLimit: { max: 1000, windowMs: 1000 } },
    { photoStorage: createLocalStorage({ dir }) });
  const db = ctx.db;
  admin = await signIn("admin");
  editor = await signIn("editor");
  viewer = await signIn("viewer");

  // One published education story (with an active consent) and one published business.
  const userId = (await db("staff_user").where({ email: "photos-editor@example.test" }).first("user_id")).user_id;
  const pillar = (slug) => db("pillar").where({ slug }).first("pillar_id").then((r) => r.pillar_id);
  const prov = await db("province").first("province_id");
  const program = (row) => db("program").insert({
    province_id: prov.province_id, latitude: -9.4, longitude: 159.9, program_status: "active", is_published: true, ...row,
  }).returning("program_id").then(([r]) => r.program_id);
  const reading = await program({ program_name: "Photo Test Reading", program_type: "project", pillar_id: await pillar("education"), description: "Reading", location_name: "Honiara" });
  businessId = await program({ program_name: "Photo Test Bakery", program_type: "business", pillar_id: await pillar("jobs"), description: "Bread for the market.", location_name: "Auki", monthly_cost_target: 1000 });
  [{ story_id: storyId }] = await db("story").insert({
    story_title: "Photo Test Story", body: "A story body", program_id: reading, status: "published", published_by_user_id: userId, published_at: new Date(),
  }).returning("story_id");
  const [consent] = await db("consent").insert({ consent_method: "verbal", recorded_by_user_id: userId, person_first: "Sample", person_last: "Person" }).returning("consent_id");
  await db("story_consent").insert({ story_id: storyId, consent_id: consent.consent_id });
});

test.after(async () => {
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("webpSize reads VP8X, VP8 and VP8L headers and refuses anything else", () => {
  assert.deepEqual(webpSize(fakeWebp(1600, 1067)), { width: 1600, height: 1067 });
  const vp8 = Buffer.alloc(30);
  vp8.write("RIFF", 0, "ascii"); vp8.write("WEBPVP8 ", 8, "ascii");
  vp8[23] = 0x9d; vp8[24] = 0x01; vp8[25] = 0x2a; vp8.writeUInt16LE(640, 26); vp8.writeUInt16LE(480, 28);
  assert.deepEqual(webpSize(vp8), { width: 640, height: 480 });
  const vp8l = Buffer.alloc(30);
  vp8l.write("RIFF", 0, "ascii"); vp8l.write("WEBPVP8L", 8, "ascii");
  vp8l[20] = 0x2f; vp8l.writeUInt32LE((320 - 1) | ((200 - 1) << 14), 21);
  assert.deepEqual(webpSize(vp8l), { width: 320, height: 200 });
  assert.equal(webpSize(Buffer.from("\x89PNG\r\n\x1a\n" + "x".repeat(40), "latin1")), null);
  assert.equal(webpSize(Buffer.from("RIFF")), null);
});

test("the story edit form shows the photo box with the consent note", async () => {
  const page = await editor.get(`/admin/data/story?edit=${storyId}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /data-record-photo data-url="\/admin\/record-photos\/story\/\d+"/);
  assert.match(page.text, /Only upload photos of people who have an active consent record/);
  assert.match(page.text, /\/js\/record-photo\.js/);
  // A viewer can read the list but gets no upload box.
  const view = await viewer.get(`/admin/data/story?edit=${storyId}`);
  assert.doesNotMatch(view.text, /data-record-photo/);
});

test("an editor uploads a story photo; it shows on /stories with alt text, size and lazy loading", async () => {
  const token = await tokenFor(editor);
  const res = await upload(editor, token, "story", storyId, fakeWebp(), { alt: "Children reading under a tree" });
  assert.equal(res.status, 200, res.text);
  assert.match(res.body.url, /^\/site-images\/[0-9a-f-]{36}\.webp$/);
  assert.equal(res.body.width, 800);
  assert.equal(res.body.height, 600);

  const pub = await request(ctx.app).get("/stories/education");
  assert.equal(pub.status, 200);
  assert.ok(pub.text.includes(`<img src="${res.body.url}" alt="Children reading under a tree" width="800" height="600" loading="lazy" decoding="async">`));
  // The stored file is served publicly as WebP.
  const img = await request(ctx.app).get(res.body.url);
  assert.equal(img.status, 200);
  assert.equal(img.headers["content-type"], "image/webp");
  // The edit form now shows the preview and a Remove button.
  const form = await editor.get(`/admin/data/story?edit=${storyId}`);
  assert.ok(form.text.includes(res.body.url));
});

test("an admin uploads a business photo; it shows on the card and the profile; remove takes it off", async () => {
  const token = await tokenFor(admin);
  const page = await admin.get(`/admin/site-editor/business-pages?edit=${businessId}`);
  assert.match(page.text, /data-url="\/admin\/record-photos\/business\/\d+"/);
  assert.doesNotMatch(page.text, /Only upload photos of people/); // the consent note is for stories

  const res = await upload(admin, token, "business", businessId, fakeWebp(1200, 800), { alt: "Fresh bread on the bakery counter" });
  assert.equal(res.status, 200, res.text);
  const list = await request(ctx.app).get("/businesses");
  assert.ok(list.text.includes(`class="business-card__photo" src="${res.body.url}" alt="Fresh bread on the bakery counter" width="1200" height="800" loading="lazy"`));
  const profile = await request(ctx.app).get("/businesses/photo-test-bakery");
  assert.equal(profile.status, 200);
  assert.ok(profile.text.includes(`<figure class="business-photo">`));
  assert.ok(profile.text.includes(res.body.url));

  const removed = await admin.post(`/admin/record-photos/business/${businessId}/remove`).set("X-CSRF-Token", token);
  assert.equal(removed.status, 200, removed.text);
  assert.doesNotMatch((await request(ctx.app).get("/businesses")).text, /business-card__photo/);
  assert.doesNotMatch((await request(ctx.app).get("/businesses/photo-test-bakery")).text, /business-photo/);
});

test("non-WebP, missing alt text, unknown records and a non-business program are refused", async () => {
  const token = await tokenFor(editor);
  const png = Buffer.from("\x89PNG\r\n\x1a\n" + "x".repeat(40), "latin1");
  assert.equal((await upload(editor, token, "story", storyId, png)).status, 400); // claims WebP but isn't
  assert.equal((await upload(editor, token, "story", storyId, png, { type: "image/png" })).status, 400);
  assert.equal((await upload(editor, token, "story", storyId, fakeWebp(), { alt: "   " })).status, 400);
  assert.equal((await upload(editor, token, "story", storyId, fakeWebp(), { alt: null })).status, 400);
  assert.equal((await upload(editor, token, "story", 999999, fakeWebp())).status, 404);
  assert.equal((await upload(editor, token, "nonsense", storyId, fakeWebp())).status, 404);
  const project = await ctx.db("program").where({ program_name: "Photo Test Reading" }).first("program_id");
  assert.equal((await upload(editor, token, "business", project.program_id, fakeWebp())).status, 404);
  // Too big: over 4 MB.
  const big = Buffer.concat([fakeWebp(), Buffer.alloc(4 * 1024 * 1024)]);
  assert.equal((await upload(editor, token, "story", storyId, big)).status, 413);
  // Bad CSRF token.
  assert.equal((await upload(editor, "not-a-token", "story", storyId, fakeWebp())).status, 403);
});

test("viewers and field staff can't upload or remove; signed-out visitors are sent to sign in", async () => {
  const token = await tokenFor(viewer);
  assert.equal((await upload(viewer, token, "story", storyId, fakeWebp())).status, 403);
  assert.equal((await viewer.post(`/admin/record-photos/story/${storyId}/remove`).set("X-CSRF-Token", token)).status, 403);
  const field = await signIn("field");
  assert.equal((await upload(field, "x", "business", businessId, fakeWebp())).status, 403);
  const anon = await upload(request(ctx.app), "x", "story", storyId, fakeWebp());
  assert.ok([302, 303, 401].includes(anon.status), String(anon.status));
  // The story photo from the earlier test is still there.
  assert.match((await request(ctx.app).get("/stories/education")).text, /alt="Children reading under a tree"/);
});

test("the photo list row is not an editable page and the page editor refuses its slug", async () => {
  // The row exists now (photos were saved above), but the Pages screen neither lists nor opens it,
  // so nobody can overwrite the photo list by "editing" it as page text.
  const pages = await admin.get("/admin/content");
  assert.equal(pages.status, 200);
  assert.doesNotMatch(pages.text, /record-photos/);
  assert.equal((await admin.get("/admin/content/record-photos")).status, 404);
});
