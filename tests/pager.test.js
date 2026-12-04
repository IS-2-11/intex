// Numbered pager partial (src/views/partials/pager.ejs) shared by Inquiries, Field reports and
// the Activity log: page numbers with "…" for long ranges, Previous/Next, hidden for one page.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const ejs = require("ejs");

const file = path.join(__dirname, "..", "src", "views", "partials", "pager.ejs");
const render = (page, pages) => ejs.renderFile(file, { page, pages, href: (n) => `/admin/inquiries?page=${n}&type=1` });
const shown = (html) => [...html.matchAll(/<li[^>]*>(?:<a[^>]*>(?:<span class="sr-only">Page <\/span>)?(\d+)<\/a>|…)<\/li>/g)].map((m) => m[1] || "…");

test("one page: no pager at all", async () => {
  assert.equal((await render(1, 1)).trim(), "");
});

test("few pages: every number is a link, current page marked", async () => {
  const html = await render(2, 4);
  assert.deepEqual(shown(html), ["1", "2", "3", "4"]);
  assert.match(html, /href="\/admin\/inquiries\?page=2&amp;type=1" aria-current="page"/);
  assert.match(html, /href="\/admin\/inquiries\?page=1&amp;type=1" rel="prev"/);
  assert.match(html, /href="\/admin\/inquiries\?page=3&amp;type=1" rel="next"/);
});

test("many pages: first, last, two either side, … for gaps", async () => {
  assert.deepEqual(shown(await render(10, 20)), ["1", "…", "8", "9", "10", "11", "12", "…", "20"]);
  assert.deepEqual(shown(await render(1, 20)), ["1", "2", "3", "…", "20"]);
  assert.deepEqual(shown(await render(4, 20)), ["1", "2", "3", "4", "5", "6", "…", "20"]);
  assert.deepEqual(shown(await render(20, 20)), ["1", "…", "18", "19", "20"]);
});

test("first and last page: Previous / Next shown but not clickable", async () => {
  assert.doesNotMatch(await render(1, 3), /rel="prev"/);
  assert.doesNotMatch(await render(3, 3), /rel="next"/);
});
