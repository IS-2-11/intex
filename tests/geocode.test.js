// Tests for reverse geocoding (src/services/geocode.js): turning GPS coordinates from the field
// app into a readable place name. Checks the address formatting, that a failed lookup quietly
// returns null (an entry is never lost because the map service is down), and that a GPS field
// entry is saved with its place_name. The geocoder is faked, so no real network calls are made.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const request = require("supertest");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp } = require("./helpers/app");
const { createGeocoder, formatPlace } = require("../src/services/geocode");

let testDb;
let ctx;
let worker;
let ids;
let geocodeCalls = [];

const guard = (req, res, next) => {
  req.user = worker;
  next();
};

test.before(async () => {
  testDb = await startTestDatabase();
  const mockGeocoder = {
    async reverseGeocode(lat, lon) {
      geocodeCalls.push({ lat, lon });
      return "Honiara, Guadalcanal, Solomon Islands";
    },
  };
  ctx = makeTestApp(testDb.env, {}, {
    fieldGuards: { guardPage: guard, guardApi: guard },
    geocoder: mockGeocoder,
  });

  const role = await ctx.db("role").where({ role_name: "field" }).first("role_id", "role_name", "can_publish");
  const [u] = await ctx.db("staff_user").insert({
    email: "geo-field@example.test", first_name: "Geo", last_name: "Worker",
    role_id: role.role_id, password_hash: "x",
  }).returning("user_id");
  worker = { user_id: u.user_id, role_name: "field", can_publish: false, first_name: "Geo", last_name: "Worker" };

  const [pil] = await ctx.db("pillar").select("pillar_id").limit(1);
  const [prov] = await ctx.db("province").select("province_id").limit(1);
  const [prog] = await ctx.db("program").insert({
    program_name: "Geo Project", program_type: "project", pillar_id: pil.pillar_id,
    description: "Geo test", province_id: prov.province_id, location_name: "Honiara",
    latitude: -9.43, longitude: 160.0, program_status: "active",
  }).returning("program_id");
  const visit = await ctx.db("entry_type").where({ type_name: "Visit" }).first("entry_type_id");
  ids = { program: prog.program_id, visit: visit.entry_type_id };
});

test.after(async () => {
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
});

test("geocode unit: formats address cleanly and degrades to null on failure", async () => {
  assert.equal(
    formatPlace({ address: { village: "Auki", state: "Malaita", country: "Solomon Islands" } }),
    "Auki, Malaita, Solomon Islands"
  );

  const ok = createGeocoder({
    fetchImpl: async (url, opts) => {
      assert.match(url, /nominatim\.openstreetmap\.org/);
      assert.equal(opts.headers["User-Agent"], "Test-Agent");
      return { ok: true, json: async () => ({ address: { city: "Honiara", country: "Solomon Islands" } }) };
    },
    userAgent: "Test-Agent",
  });
  assert.equal(await ok.reverseGeocode(-9.43, 160.0), "Honiara, Solomon Islands");

  const fail = createGeocoder({ fetchImpl: async () => { throw new Error("network down"); } });
  assert.equal(await fail.reverseGeocode(-9.43, 160.0), null);

  const http500 = createGeocoder({ fetchImpl: async () => ({ ok: false, status: 500 }) });
  assert.equal(await http500.reverseGeocode(-9.43, 160.0), null);
});

test("P-06 & F-02: GPS field entry populates place_name via geocoder; lookups include pillars", async () => {
  geocodeCalls = [];
  const lookups = await request(ctx.app).get("/field/api/lookups");
  assert.equal(lookups.status, 200);
  assert.ok(lookups.body.pillars.length >= 3);
  assert.ok(lookups.body.programs[0].pillar_id);

  const res = await request(ctx.app)
    .post("/field/api/entries")
    .set("X-Requested-With", "srca-field")
    .send({
      client_uuid: crypto.randomUUID(),
      program_id: ids.program,
      entry_type_id: ids.visit,
      entry_date: new Date().toISOString().slice(0, 10),
      device_created_at: new Date().toISOString(),
      location: { source: "gps", latitude: -9.43, longitude: 160.0, accuracy_m: 12, captured_at: new Date().toISOString() },
      metrics: [],
      photos: [],
    });
  assert.equal(res.status, 201);
  assert.equal(res.body.place_name, "Honiara, Guadalcanal, Solomon Islands");
  assert.equal(geocodeCalls.length, 1);

  const row = await ctx.db("field_entry").where({ entry_id: res.body.entry_id }).first("place_name");
  assert.equal(row.place_name, "Honiara, Guadalcanal, Solomon Islands");
});
