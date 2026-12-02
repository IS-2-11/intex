// The field app's JSON API against a real PostgreSQL 18: idempotent sync, transactions, validation,
// GPS and consent rules, photo upload, ownership and the CSRF header rule.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const request = require("supertest");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp } = require("./helpers/app");
const { createLocalStorage, createPhotoStorage, createUnavailableStorage } = require("../src/services/photoStorage");
const { sniffImage } = require("../src/routes/field");

let testDb;
let ctx;
let photoDir;
let current; // the "signed-in" user for the fake guards (null = signed out)
let alice;
let bob;
let ids; // lookup ids

const fakeGuard = (req, res, next) => {
  if (!current) return res.status(401).json({ error: "unauthenticated" });
  req.user = current;
  next();
};

const HDR = { "X-Requested-With": "srca-field" };
const uuid = () => crypto.randomUUID();
const today = () => new Date().toISOString().slice(0, 10);
const count = async (table, where = {}) => Number((await ctx.db(table).where(where).count({ n: "*" }).first()).n);
// A tiny valid-looking WebP / JPEG (only the magic bytes matter to the server).
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x1a, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(40)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40)]);

async function makeUser(email, roleName) {
  const role = await ctx.db("role").where({ role_name: roleName }).first("role_id", "role_name", "can_publish");
  const [u] = await ctx.db("staff_user").insert({ email, first_name: "Test", last_name: roleName, role_id: role.role_id, password_hash: "not-a-real-hash" }).returning("user_id");
  return { user_id: u.user_id, email, first_name: "Test", last_name: roleName, role_name: roleName, can_publish: role.can_publish };
}

test.before(async () => {
  testDb = await startTestDatabase();
  photoDir = fs.mkdtempSync(path.join(os.tmpdir(), "srca-photos-"));
  ctx = makeTestApp(testDb.env, {}, { fieldGuards: { guardPage: fakeGuard, guardApi: fakeGuard }, photoStorage: createLocalStorage({ dir: photoDir }) });
  alice = await makeUser("alice@example.com", "field");
  bob = await makeUser("bob@example.com", "field");
  const [pillar] = await ctx.db("pillar").select("pillar_id").limit(1);
  const [province] = await ctx.db("province").select("province_id").limit(1);
  const [prog] = await ctx.db("program").insert({
    program_name: "Test Garden", program_type: "project", pillar_id: pillar.pillar_id, description: "A test project",
    province_id: province.province_id, location_name: "Test Village", latitude: -9.43, longitude: 160.0, program_status: "active",
  }).returning("program_id");
  const by = (table, col, name, idCol) => ctx.db(table).where({ [col]: name }).first(idCol).then((r) => r[idCol]);
  ids = {
    program: prog.program_id,
    visit: await by("entry_type", "type_name", "Visit", "entry_type_id"),
    served: await by("entry_type", "type_name", "People served", "entry_type_id"),
    business: await by("entry_type", "type_name", "Business metrics", "entry_type_id"),
    peopleServed: await by("metric_type", "metric_name", "people_served", "metric_type_id"),
    employees: await by("metric_type", "metric_name", "employees", "metric_type_id"),
    pending: await by("review_status", "status_name", "Pending", "review_status_id"),
  };
});

test.beforeEach(() => { current = alice; });

test.after(async () => {
  await ctx?.db.destroy();
  await testDb?.stop();
  fs.rmSync(photoDir, { recursive: true, force: true });
});

const photoBody = (extra = {}) => ({
  photo_uuid: uuid(), mime: "image/webp", bytes: 1000, width: 800, height: 600, taken_at: new Date().toISOString(),
  shows_people: false, shows_minor: false, people: [], ...extra,
});
const person = (extra = {}) => ({ first: "Mary", last: "Wale", is_minor: false, ...extra });
const entryBody = (extra = {}) => ({
  client_uuid: uuid(), program_id: ids.program, entry_type_id: ids.visit, entry_date: today(), device_created_at: new Date().toISOString(),
  note: "Visited the garden.", metrics: [], location: { source: "program", gps_error: "permission_denied" }, photos: [], ...extra,
});
const post = (body, headers = HDR) => request(ctx.app).post("/field/api/entries").set(headers).send(body);

// ---------------------------------------------------------------- lookups and shell data
test("lookups: programs with their place, entry types with their numbers, metric types, user name", async () => {
  const res = await request(ctx.app).get("/field/api/lookups");
  assert.equal(res.status, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.body.user.first_name, "Test");
  const p = res.body.programs.find((x) => x.program_id === ids.program);
  assert.deepEqual([p.name, p.location_name, p.latitude, p.longitude], ["Test Garden", "Test Village", -9.43, 160]);
  const served = res.body.entry_types.find((t) => t.name === "People served");
  assert.deepEqual(served.metric_type_ids, [ids.peopleServed]);
  assert.deepEqual(res.body.entry_types.find((t) => t.name === "Visit").metric_type_ids, []);
  assert.ok(res.body.metric_types.some((m) => m.name === "monthly_revenue" && m.unit === "SBD"));
});

test("signed-out requests get 401 from the guard (fake guard here, placeholder in the app default)", async () => {
  current = null;
  assert.equal((await request(ctx.app).get("/field/api/lookups")).status, 401);
  assert.equal((await post(entryBody())).status, 401);
});

// ---------------------------------------------------------------- entries: idempotency and transactions
test("posting the same entry five times (even at once) creates exactly one entry and one set of metrics", async () => {
  const body = entryBody({ entry_type_id: ids.served, metrics: [{ metric_type_id: ids.peopleServed, value: 12 }] });
  const first = await post(body);
  assert.equal(first.status, 201);
  assert.equal(first.body.status, "created");
  assert.equal(first.body.review_status, "Pending");
  const rest = await Promise.all([1, 2, 3, 4].map(() => post(body)));
  for (const r of rest) {
    assert.equal(r.status, 200);
    assert.equal(r.body.status, "existing");
    assert.equal(r.body.entry_id, first.body.entry_id);
  }
  assert.equal(await count("field_entry", { client_uuid: body.client_uuid }), 1);
  assert.equal(await count("entry_metric", { entry_id: first.body.entry_id }), 1);
});

test("a retry after the server committed returns the existing entry and does not duplicate photos or consent", async () => {
  const photo = photoBody({ shows_people: true, consent_method: "verbal", people: [person()] });
  const body = entryBody({ photos: [photo] });
  assert.equal((await post(body)).status, 201);
  const consentBefore = await count("consent");
  const again = await post(body);
  assert.equal(again.status, 200);
  assert.equal(again.body.photos.length, 1);
  assert.equal(again.body.photos[0].upload_status, "queued");
  assert.equal(await count("photo", { photo_uuid: photo.photo_uuid }), 1);
  assert.equal(await count("consent"), consentBefore);
});

test("F-06: an edit based on an old version is kept as a conflict version, once, and nothing is overwritten", async () => {
  const body = entryBody({ note: "original" });
  assert.equal((await post(body)).status, 201);
  const entry = await ctx.db("field_entry").where({ client_uuid: body.client_uuid }).first();
  await ctx.db("field_entry").where({ entry_id: entry.entry_id }).update({ version_no: 2, note: "office fixed this" });
  const edited = { ...body, note: "phone edit", base_version: 1 };
  const r1 = await post(edited);
  assert.equal(r1.status, 200);
  assert.equal(r1.body.status, "conflict");
  assert.equal((await post(edited)).body.status, "conflict");
  const versions = await ctx.db("entry_version").where({ entry_id: entry.entry_id });
  assert.equal(versions.length, 1, "the same conflict is not stored twice");
  assert.equal(versions[0].is_conflict, true);
  assert.equal(versions[0].data_snapshot.note, "phone edit");
  assert.equal(versions[0].edited_by_user_id, alice.user_id);
  assert.equal((await ctx.db("field_entry").where({ entry_id: entry.entry_id }).first()).note, "office fixed this");
  const same = await post({ ...body, base_version: 2 });
  assert.equal(same.body.status, "existing", "matching version is just a retry");
});

test("transaction rolls back: a photo id already used by another entry refuses the whole new entry", async () => {
  const shared = photoBody();
  assert.equal((await post(entryBody({ photos: [shared] }))).status, 201);
  const second = entryBody({ entry_type_id: ids.served, metrics: [{ metric_type_id: ids.peopleServed, value: 3 }], photos: [photoBody({ shows_people: true, consent_method: "verbal", people: [person()] }), shared] });
  const consentBefore = await count("consent");
  const res = await post(second);
  assert.equal(res.status, 409);
  assert.equal(res.body.error, "photo_uuid_in_use");
  assert.equal(await count("field_entry", { client_uuid: second.client_uuid }), 0, "entry rolled back");
  assert.equal(await count("consent"), consentBefore, "consent rolled back");
  assert.equal(await count("photo", { photo_uuid: second.photos[0].photo_uuid }), 0, "first photo rolled back");
});

test("an entry id that belongs to another worker is refused", async () => {
  const body = entryBody();
  assert.equal((await post(body)).status, 201);
  current = bob;
  const res = await post(body);
  assert.equal(res.status, 409);
  assert.equal(res.body.error, "client_uuid_in_use");
});

test("recorded_by comes from the login, never from the request body", async () => {
  const body = entryBody({ recorded_by_user_id: bob.user_id, review_status_id: 999, review_status: "Approved" });
  const res = await post(body);
  assert.equal(res.status, 201);
  const row = await ctx.db("field_entry").where({ client_uuid: body.client_uuid }).first();
  assert.equal(row.recorded_by_user_id, alice.user_id);
  assert.equal(row.review_status_id, ids.pending);
});

// ---------------------------------------------------------------- validation
test("bad metrics are rejected with nothing saved: negative, unknown, duplicate, wrong for the type, missing", async () => {
  const cases = [
    [{ entry_type_id: ids.served, metrics: [{ metric_type_id: ids.peopleServed, value: -1 }] }, /0 or more/],
    [{ entry_type_id: ids.served, metrics: [{ metric_type_id: 987654, value: 1 }] }, /Unknown/],
    [{ entry_type_id: ids.served, metrics: [{ metric_type_id: ids.peopleServed, value: 1 }, { metric_type_id: ids.peopleServed, value: 2 }] }, /twice/],
    [{ entry_type_id: ids.served, metrics: [{ metric_type_id: ids.employees, value: 1 }] }, /does not belong/],
    [{ entry_type_id: ids.served, metrics: [] }, /at least one number/],
    [{ entry_type_id: ids.served, metrics: [{ metric_type_id: ids.peopleServed, value: "5" }] }, /0 or more/],
  ];
  for (const [extra, pattern] of cases) {
    const body = entryBody(extra);
    const res = await post(body);
    assert.equal(res.status, 422, JSON.stringify(extra));
    assert.match(res.body.errors.map((e) => e.message).join(" "), pattern);
    assert.equal(await count("field_entry", { client_uuid: body.client_uuid }), 0);
  }
});

test("future dates are rejected, today is fine, bad dates are rejected", async () => {
  const tomorrow = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  const res = await post(entryBody({ entry_date: tomorrow }));
  assert.equal(res.status, 422);
  assert.match(res.body.errors[0].message, /future/);
  assert.equal((await post(entryBody({ entry_date: "2026-02-30" }))).status, 422);
  assert.equal((await post(entryBody({ entry_date: today() }))).status, 201);
});

test("other required facts are checked: program, type, uuid, device time, bad JSON", async () => {
  assert.equal((await post(entryBody({ program_id: 424242 }))).status, 422);
  assert.equal((await post(entryBody({ entry_type_id: 424242 }))).status, 422);
  assert.equal((await post(entryBody({ client_uuid: "nope" }))).status, 422);
  assert.equal((await post(entryBody({ device_created_at: "yesterday-ish" }))).status, 422);
  const broken = await request(ctx.app).post("/field/api/entries").set(HDR).set("Content-Type", "application/json").send("{not json");
  assert.equal(broken.status, 400);
  assert.equal(broken.body.error, "bad_request");
});

test("GPS rules: accurate to 100 m is saved; worse is refused; fallback needs a reason and stores no coordinates", async () => {
  const ok = entryBody({ location: { source: "gps", latitude: -9.4312, longitude: 160.0123, accuracy_m: 100, captured_at: new Date().toISOString() } });
  assert.equal((await post(ok)).status, 201);
  const row = await ctx.db("field_entry").where({ client_uuid: ok.client_uuid }).first();
  assert.equal(row.location_source, "gps");
  assert.equal(Number(row.gps_accuracy_m), 100);
  assert.equal(Number(row.latitude), -9.4312);
  assert.equal(row.gps_error, null);

  const poor = await post(entryBody({ location: { source: "gps", latitude: -9.4, longitude: 160, accuracy_m: 100.5, captured_at: new Date().toISOString() } }));
  assert.equal(poor.status, 422);
  assert.match(poor.body.errors[0].message, /100 m/);
  assert.equal((await post(entryBody({ location: { source: "gps", latitude: 95, longitude: 160, accuracy_m: 10, captured_at: new Date().toISOString() } }))).status, 422);
  assert.equal((await post(entryBody({ location: { source: "program" } }))).status, 422, "fallback without a reason");
  assert.equal((await post(entryBody({ location: { source: "program", gps_error: "gremlins" } }))).status, 422);
  assert.equal((await post(entryBody({ location: undefined }))).status, 422);

  for (const reason of ["permission_denied", "unavailable", "timeout", "unsupported"]) {
    const b = entryBody({ location: { source: "program", gps_error: reason, latitude: -9, longitude: 160 } }); // stray coordinates are ignored
    assert.equal((await post(b)).status, 201, reason);
    const r = await ctx.db("field_entry").where({ client_uuid: b.client_uuid }).first();
    assert.deepEqual([r.location_source, r.gps_error, r.latitude, r.gps_accuracy_m], ["program", reason, null, null]);
  }
});

// ---------------------------------------------------------------- consent
test("a photo of people needs consent; fails closed when shows_people is missing", async () => {
  const noPeople = await post(entryBody({ photos: [photoBody({ shows_people: true, consent_method: "verbal", people: [] })] }));
  assert.equal(noPeople.status, 422);
  assert.match(noPeople.body.errors[0].message, /needs at least one person/);
  const missingFlag = photoBody({ consent_method: "verbal" });
  delete missingFlag.shows_people;
  assert.equal((await post(entryBody({ photos: [missingFlag] }))).status, 422, "missing shows_people means people are shown");
  const noMethod = await post(entryBody({ photos: [photoBody({ shows_people: true, people: [person()] })] }));
  assert.equal(noMethod.status, 422);
  assert.match(noMethod.body.errors[0].message, /how consent was given/);
  assert.equal((await post(entryBody({ photos: [photoBody({ shows_people: true, consent_method: "telepathy", people: [person()] })] }))).status, 422);
  assert.equal((await post(entryBody({ photos: [photoBody({ shows_people: true, consent_method: "verbal", people: [person({ last: " " })] })] }))).status, 422);
});

test("a child needs a guardian (names and relationship); shows_minor needs a child; a minor implies people", async () => {
  const kid = (extra) => post(entryBody({ photos: [photoBody({ shows_people: true, shows_minor: true, consent_method: "signed paper", people: [person({ first: "Sam", is_minor: true, ...extra })] })] }));
  assert.equal((await kid({})).status, 422);
  assert.equal((await kid({ guardian_first: "Ann" })).status, 422);
  assert.equal((await kid({ guardian_first: "Ann", guardian_last: "Wale" })).status, 422, "relationship required");
  const aloneMinor = await post(entryBody({ photos: [photoBody({ shows_people: true, shows_minor: true, consent_method: "verbal", people: [person()] })] }));
  assert.equal(aloneMinor.status, 422);
  assert.match(aloneMinor.body.errors[0].message, /child/);
  assert.equal((await post(entryBody({ photos: [photoBody({ shows_people: false, shows_minor: true })] }))).status, 422);

  const good = entryBody({ photos: [photoBody({ shows_people: true, shows_minor: true, consent_method: "signed paper", people: [person({ first: "Sam", is_minor: true, guardian_first: "Ann", guardian_last: "Wale", guardian_relationship: "mother" })] })] });
  const res = await post(good);
  assert.equal(res.status, 201);
  const photo = await ctx.db("photo").where({ photo_uuid: good.photos[0].photo_uuid }).first();
  assert.equal(photo.shows_people, true);
  assert.equal(photo.shows_minor, true);
  const consent = await ctx.db("photo_consent as pc").join("consent as c", "c.consent_id", "pc.consent_id").where("pc.photo_id", photo.photo_id).first();
  assert.deepEqual([consent.person_first, consent.is_minor, consent.guardian_first, consent.guardian_relationship, consent.consent_method, consent.recorded_by_user_id],
    ["Sam", true, "Ann", "mother", "signed paper", alice.user_id]);
});

test("photos without people save with no consent records; more than 5 photos is refused", async () => {
  const body = entryBody({ photos: [photoBody({ people: [] })] });
  assert.equal((await post(body)).status, 201);
  const p = await ctx.db("photo").where({ photo_uuid: body.photos[0].photo_uuid }).first();
  assert.equal(p.shows_people, false);
  assert.equal(await count("photo_consent", { photo_id: p.photo_id }), 0);
  assert.equal((await post(entryBody({ photos: Array.from({ length: 6 }, () => photoBody()) }))).status, 422);
  assert.equal((await post(entryBody({ photos: [photoBody({ people: [person()] })] }))).status, 422, "no consent rows for a photo without people");
});

// ---------------------------------------------------------------- photo upload
async function entryWithPhoto(extra = {}) {
  const photo = photoBody(extra);
  const body = entryBody({ photos: [photo] });
  assert.equal((await post(body)).status, 201);
  return photo;
}
const put = (id, buf, type = "image/webp", headers = HDR) => request(ctx.app).put(`/field/api/photos/${id}`).set(headers).set("Content-Type", type).send(buf);

test("photo upload stores the file, is idempotent, and marks the photo uploaded", async () => {
  const photo = await entryWithPhoto();
  const r1 = await put(photo.photo_uuid, WEBP);
  assert.equal(r1.status, 200);
  assert.equal(r1.body.status, "uploaded");
  const row = await ctx.db("photo").where({ photo_uuid: photo.photo_uuid }).first();
  assert.equal(row.upload_status, "uploaded");
  assert.equal(row.bytes, WEBP.length);
  assert.match(row.file_path, /^field\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.webp$/);
  assert.deepEqual(fs.readFileSync(path.join(photoDir, row.file_path)), WEBP);
  const r2 = await put(photo.photo_uuid, WEBP);
  assert.equal(r2.status, 200);
  assert.equal(r2.body.already, true);
  assert.equal(await count("photo", { photo_uuid: photo.photo_uuid }), 1);
});

test("a JPEG fallback photo is stored as .jpg", async () => {
  const photo = await entryWithPhoto({ mime: "image/jpeg" });
  assert.equal((await put(photo.photo_uuid, JPEG, "image/jpeg")).status, 200);
  const row = await ctx.db("photo").where({ photo_uuid: photo.photo_uuid }).first();
  assert.match(row.file_path, /\.jpg$/);
});

test("photo upload refuses: unknown photo, fake image bytes, wrong declared type, type mismatch, empty, too big, other worker's photo", async () => {
  assert.equal((await put(uuid(), WEBP)).status, 404, "entry not sent yet");
  assert.equal((await put("not-a-uuid", WEBP)).status, 400);
  const photo = await entryWithPhoto();
  const fake = await put(photo.photo_uuid, Buffer.from("<html>not an image</html>"));
  assert.equal(fake.status, 415);
  assert.equal(fake.body.error, "bad_image");
  assert.equal((await put(photo.photo_uuid, JPEG, "image/jpeg")).status, 415, "entry promised webp");
  assert.equal((await put(photo.photo_uuid, WEBP, "image/png")).status, 415);
  assert.equal((await put(photo.photo_uuid, Buffer.alloc(0))).status, 415);
  const big = Buffer.concat([WEBP, Buffer.alloc(3 * 1024 * 1024)]);
  const tooBig = await put(photo.photo_uuid, big);
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.body.error, "too_large");
  current = bob;
  assert.equal((await put(photo.photo_uuid, WEBP)).status, 404, "someone else's photo looks like it does not exist");
  assert.equal((await ctx.db("photo").where({ photo_uuid: photo.photo_uuid }).first()).upload_status, "queued", "nothing changed");
});

test("production without PHOTOS_BUCKET answers 503 instead of writing to disk; S3 is chosen when a bucket is set", async () => {
  const prodStorage = createPhotoStorage({ isProduction: true, photos: { bucket: "", region: "us-east-2", localDir: photoDir } });
  assert.equal(prodStorage.kind, "unavailable");
  const app2 = makeTestApp(testDb.env, {}, { fieldGuards: { guardPage: fakeGuard, guardApi: fakeGuard }, photoStorage: createUnavailableStorage("no bucket") });
  try {
    const photo = await entryWithPhoto();
    const res = await request(app2.app).put(`/field/api/photos/${photo.photo_uuid}`).set(HDR).set("Content-Type", "image/webp").send(WEBP);
    assert.equal(res.status, 503);
    assert.equal(res.body.error, "photo_storage_unavailable");
    assert.equal((await ctx.db("photo").where({ photo_uuid: photo.photo_uuid }).first()).upload_status, "queued");
  } finally { await app2.db.destroy(); }
  assert.equal(createPhotoStorage({ isProduction: true, photos: { bucket: "some-bucket", region: "us-east-2", localDir: photoDir } }).kind, "s3");
  assert.equal(createPhotoStorage({ isProduction: false, photos: { bucket: "", region: "us-east-2", localDir: photoDir } }).kind, "local");
});

test("local storage refuses a path that escapes its folder", async () => {
  const s = createLocalStorage({ dir: photoDir });
  await assert.rejects(s.put({ key: "../escape.webp", body: WEBP }));
});

test("sniffImage recognises WebP and JPEG by their first bytes only", () => {
  assert.equal(sniffImage(WEBP), "image/webp");
  assert.equal(sniffImage(JPEG), "image/jpeg");
  assert.equal(sniffImage(Buffer.from("GIF89a....")), null);
  assert.equal(sniffImage(Buffer.alloc(2)), null);
});

// ---------------------------------------------------------------- my entries
test("my-entries lists only this worker's entries with the review status, reviewer note and photo counts", async () => {
  const mine = entryBody({ photos: [photoBody()] });
  assert.equal((await post(mine)).status, 201);
  const entry = await ctx.db("field_entry").where({ client_uuid: mine.client_uuid }).first();
  const needs = await ctx.db("review_status").where({ status_name: "Needs update" }).first();
  await ctx.db("field_entry").where({ entry_id: entry.entry_id }).update({ review_status_id: needs.review_status_id, review_note: "Please add the village name." });
  current = bob;
  const bobsOwn = entryBody();
  await post(bobsOwn);
  current = alice;
  const res = await request(ctx.app).get("/field/api/my-entries");
  assert.equal(res.status, 200);
  const row = res.body.entries.find((e) => e.client_uuid === mine.client_uuid);
  assert.equal(row.review_status, "Needs update");
  assert.equal(row.review_note, "Please add the village name.");
  assert.equal(row.photos, 1);
  assert.equal(row.photos_uploaded, 0);
  assert.equal(row.entry_date, today());
  assert.ok(!res.body.entries.some((e) => e.client_uuid === bobsOwn.client_uuid));
});

// ---------------------------------------------------------------- CSRF
test("state-changing API calls need the custom header and a same-origin browser", async () => {
  const noHeader = await post(entryBody(), {});
  assert.equal(noHeader.status, 403);
  const wrongValue = await post(entryBody(), { "X-Requested-With": "XMLHttpRequest" });
  assert.equal(wrongValue.status, 403);
  const crossSite = await post(entryBody(), { ...HDR, "Sec-Fetch-Site": "cross-site" });
  assert.equal(crossSite.status, 403);
  assert.equal((await post(entryBody(), { ...HDR, "Sec-Fetch-Site": "same-origin" })).status, 201);
  // A cross-site HTML form can only send these simple content types, and the custom header is missing anyway.
  const form = await request(ctx.app).post("/field/api/entries").type("form").send({ client_uuid: uuid() });
  assert.equal(form.status, 403);
  // Not JSON even with the header: not accepted as an entry.
  const text = await request(ctx.app).post("/field/api/entries").set(HDR).type("text/plain").send("hello");
  assert.equal(text.status, 422);
  assert.equal((await put(uuid(), WEBP, "image/webp", {})).status, 403);
  assert.equal((await request(ctx.app).get("/field/api/lookups")).status, 200, "reads need no header");
});

test("retrying a signed photo keeps one signature for each person and the original signing time", async () => {
  const bits = Buffer.alloc(3840);
  bits.fill(255, 15, 40);
  const signedAt = new Date(Date.now() - 60000).toISOString();
  const signer = { signature: bits.toString("base64"), terms_version: "photo-v1", consented_at: signedAt };
  const photo = photoBody({ shows_people: true, consent_method: "in-app", people: [
    person({ ...signer, first: "Alex" }), person({ ...signer, first: "Taylor", is_minor: true,
      guardian_first: "Chris", guardian_last: "Demo", guardian_relationship: "parent" }),
  ] });
  const body = entryBody({ photos: [photo] });
  assert.equal((await post(body)).status, 201);
  assert.equal((await post(body)).status, 200);
  const records = await ctx.db("photo as p").join("photo_consent as pc", "pc.photo_id", "p.photo_id")
    .join("consent as c", "c.consent_id", "pc.consent_id").where("p.photo_uuid", photo.photo_uuid)
    .select("c.consent_id", "c.signature_png", "c.consented_at", "c.signed_terms");
  assert.equal(new Set(records.map(r => r.consent_id)).size, 2);
  assert.equal(records.length, 2);
  for (const r of records) {
    assert.equal(r.signature_png.subarray(1, 4).toString(), "PNG");
    assert.equal(r.consented_at.toISOString(), signedAt);
    assert.match(r.signed_terms, /photo shown here/);
  }
});
