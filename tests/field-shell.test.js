// The field app's shell: page, manifest, service worker headers, and the first-load size budget (F-07).
// None of this needs the database (the app is built, but no query runs), so this file is fast.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const request = require("supertest");
const { makeTestApp } = require("./helpers/app");

const DB_ENV = { DB_HOST: "127.0.0.1", DB_PORT: "1", DB_NAME: "none", DB_USER: "none", DB_PASSWORD: "none" };
const allow = (req, res, next) => { req.user = { user_id: 1, role_name: "field", first_name: "T", last_name: "T", email: "t@example.com", can_publish: false }; next(); };
const guards = { guardPage: allow, guardApi: allow };

let ctx;
test.before(() => { ctx = makeTestApp(DB_ENV, {}, { fieldGuards: guards }); });
test.after(() => ctx.db.destroy());

test("with the real sign-in guard, /field redirects to login and the API answers 401", async () => {
  const closed = makeTestApp(DB_ENV);
  try {
    const page = await request(closed.app).get("/field");
    assert.equal(page.status, 303);
    assert.equal(page.headers.location, "/login?next=%2Ffield");
    for (const [method, url] of [["get", "/field/api/lookups"], ["get", "/field/api/my-entries"], ["post", "/field/api/entries"], ["put", "/field/api/photos/00000000-0000-4000-8000-000000000000"]]) {
      const res = await request(closed.app)[method](url);
      assert.equal(res.status, 401, `${method} ${url}`);
      assert.equal(res.body.error, "Sign in required");
    }
  } finally {
    await closed.db.destroy();
  }
});

test("placeholder guard lets field/admin/editor through and refuses viewers", () => {
  const { placeholderGuardApi } = require("../src/middleware/fieldGuard");
  const run = (user) => { let out = "next"; placeholderGuardApi({ user }, { status: (c) => ({ json: () => { out = c; } }) }, () => {}); return out; };
  assert.equal(run(undefined), 401);
  assert.equal(run({ role_name: "viewer" }), 401);
  for (const r of ["field", "admin", "editor"]) { let called = false; placeholderGuardApi({ user: { role_name: r } }, {}, () => { called = true; }); assert.ok(called, r); }
});

test("the shell page is served, not cached by the browser, and has no inline script or style", async () => {
  const res = await request(ctx.app).get("/field");
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /text\/html/);
  assert.equal(res.headers["cache-control"], "no-cache");
  assert.match(res.text, /rel="manifest" href="\/field\/manifest.webmanifest"/);
  assert.doesNotMatch(res.text, /<script(?![^>]*\ssrc=)/);
  assert.doesNotMatch(res.text, /\sstyle=/);
  assert.equal((await request(ctx.app).get("/field/")).status, 200);
});

test("manifest is valid for an installable app and starts at /field", async () => {
  const res = await request(ctx.app).get("/field/manifest.webmanifest");
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /application\/manifest\+json/);
  const m = JSON.parse(res.text);
  assert.equal(m.start_url, "/field");
  assert.equal(m.scope, "/field");
  assert.equal(m.display, "standalone");
  const sizes = m.icons.map((i) => i.sizes);
  assert.ok(sizes.includes("192x192") && sizes.includes("512x512"));
  for (const icon of m.icons) {
    const r = await request(ctx.app).get(icon.src);
    assert.equal(r.status, 200, icon.src);
    assert.match(r.headers["content-type"], /image\/png/);
  }
});

test("service worker: scope header, no caching, version and every shell file listed", async () => {
  const res = await request(ctx.app).get("/field/sw.js");
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /javascript/);
  assert.equal(res.headers["service-worker-allowed"], "/field");
  assert.equal(res.headers["cache-control"], "no-cache");
  assert.doesNotMatch(res.text, /__VERSION__|__ASSETS__/);
  assert.match(res.text, /const VERSION = "[0-9a-f]{12}"/);
  for (const f of ["/field/static/app.js", "/field/static/app.css", "/field/static/sync.js", "/field/static/db.js", "/field/static/icon-192.png", "/field/manifest.webmanifest"]) {
    assert.ok(res.text.includes(f), `sw.js should precache ${f}`);
  }
  // Module version (default): imports the shared sender and handles Background Sync (12-04).
  assert.match(res.text, /import \{ backgroundSend \} from "\/field\/static\/sync\.js"/);
  assert.match(res.text, /addEventListener\("sync"/);
  // Classic fallback for browsers without module service workers: same caching, no import, no sync.
  const classic = await request(ctx.app).get("/field/sw.js?classic=1");
  assert.equal(classic.status, 200);
  assert.doesNotMatch(classic.text, /^import |^\/\/ MODULE-ONLY-START|addEventListener\("sync"/m);
  assert.match(classic.text, /addEventListener\("fetch"/);
  assert.ok(classic.text.includes("/field/static/sync.js"), "classic copy still precaches the app files");
  // The files are reachable without a login (the browser fetches them itself).
  const closed = makeTestApp(DB_ENV);
  try {
    assert.equal((await request(closed.app).get("/field/sw.js")).status, 200);
    assert.equal((await request(closed.app).get("/field/static/app.js")).status, 200);
    assert.equal((await request(closed.app).get("/field/manifest.webmanifest")).status, 200);
  } finally { await closed.db.destroy(); }
});

test("the app's security policy still blocks inline scripts on /field", async () => {
  const csp = (await request(ctx.app).get("/field")).headers["content-security-policy"];
  assert.match(csp, /script-src 'self'/);
  assert.doesNotMatch(csp, /unsafe-inline/);
});

// ---- F-07: first load budget ----
// Counts what a first visit downloads: page + CSS + every script module it imports + manifest + icons,
// text compressed with gzip like the server does. The plan's hard limit is 1 MB; our target is far lower.
test("first load of /field is well under the 1 MB budget (target 150 KB)", async () => {
  const gz = (buf) => zlib.gzipSync(buf).length;
  const fetchBuf = async (url) => {
    const r = await request(ctx.app).get(url).buffer(true).parse((res, cb) => { const c = []; res.on("data", (d) => c.push(d)); res.on("end", () => cb(null, Buffer.concat(c))); });
    assert.equal(r.status, 200, url);
    return r.body;
  };
  const sizes = {};
  const html = (await fetchBuf("/field")).toString();
  sizes["/field"] = gz(Buffer.from(html));
  const queue = [...html.matchAll(/(?:href|src)="(\/field\/[^"]+)"/g)].map((m) => m[1]);
  const seen = new Set();
  while (queue.length) {
    const url = queue.shift();
    if (seen.has(url)) continue;
    seen.add(url);
    const body = await fetchBuf(url);
    sizes[url] = /\.png$/.test(url) ? body.length : gz(body);
    if (url.endsWith(".js")) {
      for (const m of body.toString().matchAll(/from "\.\/([\w.-]+)"/g)) queue.push(`/field/static/${m[1]}`);
    }
  }
  sizes["/field/sw.js"] = gz(await fetchBuf("/field/sw.js"));
  for (const i of JSON.parse((await fetchBuf("/field/manifest.webmanifest")).toString()).icons) if (!seen.has(i.src)) { sizes[i.src] = (await fetchBuf(i.src)).length; }
  sizes["/field/manifest.webmanifest"] = gz(await fetchBuf("/field/manifest.webmanifest"));
  const total = Object.values(sizes).reduce((a, b) => a + b, 0);
  console.log(`# /field first load: ${total} bytes (compressed) ${JSON.stringify(sizes)}`);
  assert.ok(total < 1_000_000, `first load is ${total} bytes`);
  assert.ok(total < 150_000, `first load is ${total} bytes, over the 150 KB target`);
});
