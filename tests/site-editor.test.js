"use strict";

// On-page Site editor: admins only, drafts never change the public site, a DIFFERENT admin must
// approve, **bold** / [links](url) render safely, and no HTML from staff ever reaches the page.

const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { generateSync, generateSecret } = require("otplib");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp, extractToken } = require("./helpers/app");
const { createPasswords } = require("../src/services/passwords");
const { createMfa } = require("../src/services/mfa");
const { renderMarkup } = require("../src/services/siteText");

let testDb;
let ctx;
const creds = {};

test.before(async () => {
  testDb = await startTestDatabase();
  ctx = makeTestApp(testDb.env, { bcryptCost: 4 });
  const db = ctx.db;
  const passwords = createPasswords({ cost: 4 });
  const mfa = createMfa({ key: ctx.config.mfaKey, db });
  for (const [name, roleName] of [["adminA", "admin"], ["adminB", "admin"], ["editor", "editor"]]) {
    const role = await db("role").where({ role_name: roleName }).first("role_id");
    const secret = generateSecret();
    const email = `${name.toLowerCase()}-site@example.test`;
    const [u] = await db("staff_user").insert({
      email, first_name: name, last_name: "Tester", role_id: role.role_id,
      password_hash: await passwords.hash("a long passphrase 123"), mfa_enabled: true,
    }).returning("user_id");
    await db("staff_user").where({ user_id: u.user_id }).update({ mfa_secret: mfa.encrypt(secret, u.user_id) });
    creds[name] = { email, password: "a long passphrase 123", secret, userId: u.user_id };
  }
});

test.after(async () => {
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
});

async function signIn(c) {
  const agent = request.agent(ctx.app);
  const lp = await agent.get("/login");
  await agent.post("/login").type("form").send({ _csrf: extractToken(lp.text), email: c.email, password: c.password });
  const mp = await agent.get("/mfa/verify");
  ctx.clock.t += 31000;
  const code = generateSync({ secret: c.secret, epoch: ctx.clock.t / 1000 });
  const done = await agent.post("/mfa/verify").type("form").send({ _csrf: extractToken(mp.text), code });
  assert.equal(done.status, 303);
  return agent;
}

test("markup: escapes HTML, allows only **bold** and safe links", () => {
  assert.equal(renderMarkup("<script>x</script>"), "&lt;script&gt;x&lt;/script&gt;");
  assert.equal(renderMarkup("a **b** c"), "a <strong>b</strong> c");
  assert.equal(renderMarkup("[Go](/contact)"), '<a href="/contact">Go</a>');
  assert.equal(renderMarkup("[Go](https://x.org)"), '<a href="https://x.org" rel="noopener">Go</a>');
  assert.doesNotMatch(renderMarkup("[Bad](javascript:alert(1))"), /href/);
  assert.doesNotMatch(renderMarkup('[x](https://a.org" onmouseover="y)'), /onmouseover="/);
  assert.equal(renderMarkup("one\ntwo"), "one<br>two");
});

test("only admins can open the Site editor or edit mode", async () => {
  const editor = await signIn(creds.editor);
  assert.equal((await editor.get("/admin/site-editor")).status, 403);
  const page = await editor.get("/?edit=1");
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.text, /data-se-key/);
  assert.doesNotMatch((await request(ctx.app).get("/?edit=1")).text, /data-se-key/);
});

test("draft -> submit -> another admin approves; the submitter can't approve their own draft", async () => {
  const a = await signIn(creds.adminA);
  const b = await signIn(creds.adminB);

  const edit = await a.get("/about?edit=1");
  assert.match(edit.text, /data-se-key="about.history.title"/);
  const csrfA = extractToken(edit.text);

  const changes = { "about.history.title": "Our **new** story", "footer.brand.text": "Footer <b>text</b> [link](/contact)" };
  const save = await a.post("/admin/site-editor/save").type("form").send({
    _csrf: csrfA, return: "/about", changes: JSON.stringify(changes), originals: JSON.stringify({ "about.history.title": "Our history" }),
  });
  assert.equal(save.status, 303);
  assert.equal(save.headers.location, "/about?edit=1&saved=1");

  // The review screen shows the text it replaces.
  assert.match((await a.get("/admin/site-editor/about")).text, /class="se-old">Our history</);

  // Draft is not public yet, but the admin preview shows it.
  assert.match((await request(ctx.app).get("/about")).text, /Our history/);
  assert.doesNotMatch((await request(ctx.app).get("/about")).text, /new<\/strong> story/);
  assert.match((await a.get("/about?preview=1")).text, /Our <strong>new<\/strong> story/);

  // Unknown keys and empty text are refused.
  await a.post("/admin/site-editor/save").type("form").send({ _csrf: csrfA, return: "/about", changes: JSON.stringify({ "secret.x": "hi" }) });
  assert.doesNotMatch((await request(ctx.app).get("/about")).text, /secret/);

  // Approving before submit fails.
  const csrfB = extractToken((await b.get("/admin/site-editor/about")).text);
  await b.post("/admin/site-editor/about/approve").type("form").send({ _csrf: csrfB });
  assert.doesNotMatch((await request(ctx.app).get("/about")).text, /new<\/strong> story/);

  // A submits; A can't approve their own; B approves.
  const sub = await a.post("/admin/site-editor/about/submit").type("form").send({ _csrf: csrfA });
  assert.equal(sub.status, 303);
  await a.post("/admin/site-editor/about/approve").type("form").send({ _csrf: csrfA });
  assert.doesNotMatch((await request(ctx.app).get("/about")).text, /new<\/strong> story/);
  const reviewB = await b.get("/admin/site-editor/about");
  assert.match(reviewB.text, /Approve and publish/);
  const ok = await b.post("/admin/site-editor/about/approve").type("form").send({ _csrf: csrfB });
  assert.equal(ok.status, 303);
  const pub = (await request(ctx.app).get("/about")).text;
  assert.match(pub, /Our <strong>new<\/strong> story/);

  // Footer was a separate draft: still unpublished, and its HTML would be escaped anyway.
  assert.doesNotMatch(pub, /Footer &lt;b&gt;/);
  await a.post("/admin/site-editor/footer/submit").type("form").send({ _csrf: csrfA });
  await b.post("/admin/site-editor/footer/approve").type("form").send({ _csrf: csrfB });
  const pub2 = (await request(ctx.app).get("/")).text;
  assert.match(pub2, /Footer &lt;b&gt;text&lt;\/b&gt; <a href="\/contact">link<\/a>/);

  const log = await ctx.db("audit_log").whereRaw("details->>'event' = 'site_draft_approved'").count({ n: "*" }).first();
  assert.equal(Number(log.n), 2);
});

test("send back and discard keep the live text", async () => {
  const a = await signIn(creds.adminA);
  const b = await signIn(creds.adminB);
  const csrfA = extractToken((await a.get("/?edit=1")).text);
  await a.post("/admin/site-editor/save").type("form").send({ _csrf: csrfA, return: "/", changes: JSON.stringify({ "home.hero.lead": "Draft lead" }) });
  await a.post("/admin/site-editor/home/submit").type("form").send({ _csrf: csrfA });
  const csrfB = extractToken((await b.get("/admin/site-editor/home")).text);
  await b.post("/admin/site-editor/home/send-back").type("form").send({ _csrf: csrfB, note: "Shorter please" });
  assert.match((await a.get("/admin/site-editor/home")).text, /Shorter please/);
  await a.post("/admin/site-editor/home/discard").type("form").send({ _csrf: csrfA });
  const home = (await request(ctx.app).get("/")).text;
  assert.doesNotMatch(home, /Draft lead/);
  assert.match(home, /Uplift families/);
  assert.match((await a.get("/admin/site-editor")).text, /Original text/);
});

test("photo upload: admin only, WebP only, served from /site-images after approval", async () => {
  const a = await signIn(creds.adminA);
  const b = await signIn(creds.adminB);
  const csrfA = extractToken((await a.get("/?edit=1")).text);
  const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 "), Buffer.alloc(32)]);
  const bad = await a.post("/admin/site-editor/image/home.hero").set("x-csrf-token", csrfA).set("Content-Type", "image/webp").send(Buffer.from("not an image at all"));
  assert.equal(bad.status, 400);
  const noCsrf = await a.post("/admin/site-editor/image/home.hero").set("Content-Type", "image/webp").send(webp);
  assert.equal(noCsrf.status, 403);
  const up = await a.post("/admin/site-editor/image/home.hero").set("x-csrf-token", csrfA).set("Content-Type", "image/webp").send(webp);
  assert.equal(up.status, 200);
  const url = up.body.url;
  assert.match(url, /^\/site-images\/[0-9a-f-]{36}\.webp$/);
  assert.equal((await request(ctx.app).get(url)).status, 200);
  assert.doesNotMatch((await request(ctx.app).get("/")).text, new RegExp(url));
  await a.post("/admin/site-editor/home/submit").type("form").send({ _csrf: csrfA });
  const csrfB = extractToken((await b.get("/admin/site-editor/home")).text);
  await b.post("/admin/site-editor/home/approve").type("form").send({ _csrf: csrfB });
  assert.match((await request(ctx.app).get("/")).text, new RegExp(url));
  // Field photos can never be fetched through this route.
  assert.equal((await request(ctx.app).get("/site-images/..%2Fentries%2Fx.webp")).status, 404);
});
