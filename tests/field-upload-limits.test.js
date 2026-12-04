// Guards the photo size limits that live in three different places, so they can't drift apart again.
// Bug this prevents (12-03): Beanstalk's nginx refused uploads over its 1 MB default while the app and
// phone allowed 2.5-3 MB, so bigger field photos failed with "The server did not accept a photo."
//   - phone target   : MAX_BYTES in src/field/static/photo.js (small, for slow 3G)
//   - app limit      : MAX_PHOTO_BYTES in src/validation/fieldEntry.js
//   - nginx limit    : client_max_body_size in .platform/nginx/conf.d/upload-size.conf
// Required order: phone target < 1 MB, and phone target < app limit <= nginx limit.
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { MAX_PHOTO_BYTES } = require("../src/validation/fieldEntry");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// "900 * 1024" -> 921600. Only digits and "*" are allowed, so nothing else can be evaluated.
function product(expr) {
  assert.match(expr, /^[\d\s*]+$/, `unexpected size expression: ${expr}`);
  return expr.split("*").reduce((n, part) => n * Number(part.trim()), 1);
}

function nginxLimitBytes() {
  const conf = read(".platform/nginx/conf.d/upload-size.conf");
  const m = conf.match(/^\s*client_max_body_size\s+(\d+)([kKmM]?)\s*;/m);
  assert.ok(m, "client_max_body_size is missing from the nginx config");
  const unit = { "": 1, k: 1024, m: 1024 * 1024 }[m[2].toLowerCase()];
  return Number(m[1]) * unit;
}

function phoneTargetBytes() {
  const m = read("src/field/static/photo.js").match(/export const MAX_BYTES = ([^;]+);/);
  assert.ok(m, "MAX_BYTES is missing from photo.js");
  return product(m[1]);
}

test("nginx accepts every photo the app accepts", () => {
  assert.ok(nginxLimitBytes() >= MAX_PHOTO_BYTES, `nginx ${nginxLimitBytes()} < app ${MAX_PHOTO_BYTES}`);
});

test("nginx accepts every accountability PDF the app accepts", () => {
  const { MAX_DOCUMENT_BYTES } = require("../src/routes/documentFiles");
  assert.ok(nginxLimitBytes() >= MAX_DOCUMENT_BYTES, `nginx ${nginxLimitBytes()} < documents ${MAX_DOCUMENT_BYTES}`);
});

test("phones aim for photos under 1 MB, below the app limit", () => {
  const target = phoneTargetBytes();
  assert.ok(target < 1024 * 1024, `phone target ${target} is not under 1 MB`);
  assert.ok(target < MAX_PHOTO_BYTES, `phone target ${target} is not under the app limit ${MAX_PHOTO_BYTES}`);
});

test("the phone explains a 'too big' answer instead of a vague failure", () => {
  assert.match(read("src/field/static/sync.js"), /r\.status === 413/);
});
