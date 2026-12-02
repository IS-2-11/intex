"use strict";

// Brief: every in-country public page must load in under 1 MB on first visit.
// This adds up the HTML plus every same-origin file the page references
// (CSS, scripts, images, every srcset candidate and every font in site.css),
// uncompressed. That is an upper bound on a real first load, so a pass here
// means the page is under budget on any screen size.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp } = require("./helpers/app");

const BUDGET_BYTES = 1024 * 1024;
const PAGES = [
  "/",
  "/about",
  "/contact",
  "/get-involved",
  "/get-involved/donors",
  "/get-involved/universities",
  "/get-involved/businesses",
  "/inquire",
  "/privacy",
  "/accessibility",
  "/login",
];

let testDb;
let ctx;

test.before(async () => {
  testDb = await startTestDatabase();
  ctx = makeTestApp(testDb.env, { bcryptCost: 4 });
});

test.after(async () => {
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
});

function localRefs(text, pattern) {
  const refs = new Set();
  for (const m of text.matchAll(pattern)) {
    for (const part of m[1].split(",")) {
      const url = part.trim().split(/\s+/)[0];
      if (url.startsWith("/") && !url.startsWith("//")) refs.add(url.split("#")[0]);
    }
  }
  return refs;
}

async function bytesOf(agent, url) {
  const res = await agent.get(url).buffer(true).parse((r, cb) => {
    const chunks = [];
    r.on("data", (c) => chunks.push(c));
    r.on("end", () => cb(null, Buffer.concat(chunks)));
  });
  assert.equal(res.status, 200, `${url} should load`);
  return res.body.length;
}

test("every public page stays under 1 MB on first load", async () => {
  const agent = request(ctx.app);
  const sizes = new Map();
  const sizeOf = async (url) => {
    if (!sizes.has(url)) sizes.set(url, await bytesOf(agent, url));
    return sizes.get(url);
  };

  for (const page of PAGES) {
    const html = await agent.get(page);
    assert.equal(html.status, 200, `${page} should load`);
    const refs = new Set([
      ...localRefs(html.text, /\s(?:src|srcset)="([^"]+)"/g),
      ...localRefs(html.text, /<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g),
    ]);
    for (const css of [...refs].filter((r) => r.endsWith(".css"))) {
      const sheet = await agent.get(css);
      for (const r of localRefs(sheet.text, /url\(["']?([^"')]+)["']?\)/g)) refs.add(r);
    }
    let total = Buffer.byteLength(html.text);
    for (const r of refs) total += await sizeOf(r);
    assert.ok(total < BUDGET_BYTES, `${page} is ${Math.round(total / 1024)} KB, over the 1 MB budget`);
  }
});
