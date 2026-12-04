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
  const pillar = await db("pillar").where({ slug: "jobs" }).first("pillar_id");
  const province = await db("province").first("province_id");
  await db("program").insert({
    program_name: "Editor Test Bakery", program_type: "business", program_status: "active",
    pillar_id: pillar.pillar_id, province_id: province.province_id, location_name: "Auki",
    latitude: -8.77, longitude: 160.70, description: "Bread for the market.", is_published: true,
  });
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

test("all public page variants expose their own editable copy to admins", async () => {
  const a = await signIn(creds.adminA);

  const publicPages = [
    ["/contact", "contact.hero.title"],
    ["/businesses", "businesses.hero.title"],
    ["/businesses/editor-test-bakery", "businesses.profile.about"],
    ["/impact", "impact.hero.title"],
    ["/stories/education", "stories.education.hero.title"],
    ["/stories/basic-needs", "stories.basic-needs.hero.title"],
    ["/stories/jobs", "stories.jobs.hero.title"],
    ["/financial-reports", "financial-reports.hero.title"],
    ["/accountability", "financial-reports.hero.title"],
    ["/project-board", "project-board.hero.title"],
    ["/inquire", "inquire.hero.title"],
    ["/inquire/thanks", "inquire.thanks.title"],
    ["/privacy", "privacy.intro.title"],
    ["/accessibility", "accessibility.intro.title"],
  ];

  for (const [path, key] of publicPages) {
    const editing = await a.get(path + "?edit=1").expect(200);
    assert.ok(editing.text.includes(`data-se-key="${key}"`), path);
    assert.doesNotMatch(editing.text, /data-se-key="footer\./, path);
    const publicPage = await request(ctx.app).get(path + "?edit=1").expect(200);
    assert.doesNotMatch(publicPage.text, /data-se-key=|data-se-img=/, path);
  }

  const contact = await a.get("/contact?edit=contact");
  assert.match(contact.text, /data-se-img="contact.hero"/);
  const businesses = await a.get("/businesses?edit=businesses");
  assert.match(businesses.text, /data-se-img="businesses.hero"/);
  assert.ok(businesses.text.includes('href="/businesses/editor-test-bakery?edit=businesses" data-se-navigation'));
  const stories = await a.get("/stories/education?edit=stories");
  assert.ok(stories.text.includes('href="/stories/basic-needs?edit=stories" data-se-navigation'));
  const inquiry = await a.get("/admin/site-editor/inquire");
  assert.ok(inquiry.text.includes('href="/inquire/thanks?edit=inquire"'));

  const footer = await a.get("/contact?edit=footer").expect(200);
  assert.match(footer.text, /data-se-key="footer\./);
  assert.doesNotMatch(footer.text, /data-se-key="contact\.|data-se-img="contact\./);
});

test("a new page shows a saved draft only in the admin preview until a different admin publishes it", async () => {
  const a = await signIn(creds.adminA);
  const b = await signIn(creds.adminB);
  const edit = await a.get("/contact?edit=contact").expect(200);
  const csrfA = extractToken(edit.text);
  const saved = await a.post("/admin/site-editor/save").type("form").send({
    _csrf: csrfA, group: "contact", return: "/contact",
    changes: JSON.stringify({ "contact.hero.title": "Get in touch with our team" }),
  }).expect(303);
  assert.equal(saved.headers.location, "/contact?edit=contact&saved=1");
  assert.match((await a.get("/contact?preview=1")).text, /<h1>Get in touch with our team<\/h1>/);
  assert.match((await request(ctx.app).get("/contact?preview=1")).text, /<h1>Contact Solomon Rise<\/h1>/);

  await a.post("/admin/site-editor/contact/submit").type("form").send({ _csrf: csrfA }).expect(303);
  const review = await b.get("/admin/site-editor/contact").expect(200);
  await b.post("/admin/site-editor/contact/approve").type("form").send({ _csrf: extractToken(review.text) }).expect(303);
  assert.match((await request(ctx.app).get("/contact")).text, /<h1>Get in touch with our team<\/h1>/);
});

test("business page deletion requires a different administrator and preserves the program record", async () => {
  const admin = await signIn(creds.adminA);
  const reviewer = await signIn(creds.adminB);
  const staff = await signIn(creds.editor);
  const link = "/admin/site-editor/business-pages";
  const publicPath = "/businesses/site-editor-market";
  const otherPath = "/businesses/editor-test-bakery";
  const visitor = request(ctx.app);
  const pillar = await ctx.db("pillar").where({ slug: "jobs" }).first("pillar_id");
  const province = await ctx.db("province").first("province_id");

  const home = await admin.get("/admin/site-editor").expect(200);
  const manageButton = home.text.indexOf(`href="${link}">Manage business pages`);
  const areaList = home.text.indexOf('aria-label="Editable areas"');
  assert.ok(areaList >= 0 && manageButton > areaList);
  assert.match(home.text, /staff-nav__subnav[\s\S]*?>Business manager<\/a>/);
  const listing = await admin.get(link).expect(200);
  assert.match(listing.text, /Add business page/);
  assert.doesNotMatch(listing.text, /name="program_type"|\/delete"/);
  await staff.get(link).expect(403);
  const form = {
    _csrf: extractToken(listing.text), program_name: "Site Editor Market", program_type: "project",
    pillar_id: pillar.pillar_id, province_id: province.province_id, location_name: "Auki",
    description: "Fresh food for the market.", program_status: "active",
  };
  const saved = await admin.post(link).type("form").send(form).expect(303);
  const editPath = new URL(saved.headers.location, "http://example.test");
  const id = Number(editPath.searchParams.get("edit"));
  const item = await ctx.db("program").where({ program_id: id }).first();
  assert.equal(item.program_type, "business");
  assert.equal(item.is_published, false);
  await visitor.get(publicPath).expect(404);

  const edit = await admin.get(saved.headers.location).expect(200);
  assert.match(edit.text, /Fresh food for the market/);
  assert.match(edit.text, /Saved as a hidden draft/);
  await admin.post(`${link}/${id}/publish`).type("form").send(form).expect(303);
  assert.match((await visitor.get(publicPath).expect(200)).text, /Fresh food for the market/);
  assert.match((await admin.get(`${link}?edit=${id}`).expect(200)).text, /Request business page deletion/);

  const changed = { ...form, description: "We now sell fresh fruit." };
  await admin.post(`${link}/${id}`).type("form").send(changed).expect(303);
  assert.doesNotMatch((await visitor.get(publicPath).expect(200)).text, /fresh fruit/);
  await admin.post(`${link}/${id}/publish`).type("form").send(changed).expect(303);
  assert.match((await visitor.get(publicPath).expect(200)).text, /fresh fruit/);

  const requestPath = `${link}/${id}/request-deletion`;
  const approvePath = `${link}/${id}/approve-deletion`;
  const declinePath = `${link}/${id}/decline-deletion`;
  const credentials = { _csrf: form._csrf };
  await staff.post(requestPath).type("form").send(credentials).expect(403);
  await admin.post(`/admin/data/program/${id}/delete`).type("form").send(credentials).expect(422);
  await admin.post(`/admin/data/program/${id}/unpublish`).type("form").send(credentials).expect(422);
  await admin.post(requestPath).type("form").send({ ...credentials, reason: "This business is no longer operating." }).expect(303);
  await visitor.get(publicPath).expect(200);
  const requester = await admin.get(link).expect(200);
  assert.match(requester.text, /Waiting for another administrator/);
  assert.doesNotMatch(requester.text, /Approve deletion/);

  const firstReview = await reviewer.get(link).expect(200);
  assert.match(firstReview.text, /This business is no longer operating/);
  assert.match(firstReview.text, /Approve deletion/);
  assert.match(firstReview.text, /business-pages" aria-current="page">Business manager/);
  const reviewCsrf = extractToken(firstReview.text);
  const requestId = (html) => html.match(/name="request_id" value="(\d+)"/)[1];
  const firstId = requestId(firstReview.text);
  await reviewer.post(approvePath).type("form").send({ request_id: firstId }).expect(403);
  await admin.post(approvePath).type("form").send({ ...credentials, request_id: firstId }).expect(422);
  await admin.post(`${link}/${id}/publish`).type("form").send(changed).expect(422);
  await reviewer.post(declinePath).type("form").send({ _csrf: reviewCsrf, request_id: firstId }).expect(303);
  await visitor.get(publicPath).expect(200);

  await admin.post(requestPath).type("form").send(credentials).expect(303);
  const requestAgain = await reviewer.get(link).expect(200);
  const secondId = requestId(requestAgain.text);
  assert.notEqual(secondId, firstId);
  await reviewer.post(approvePath).type("form").send({ _csrf: reviewCsrf, request_id: firstId }).expect(422);
  await visitor.get(publicPath).expect(200);
  await reviewer.post(approvePath).type("form").send({ _csrf: reviewCsrf, request_id: secondId }).expect(303);
  await visitor.get(publicPath).expect(404);
  assert.doesNotMatch((await admin.get(link).expect(200)).text, /Site Editor Market/);
  await admin.get(`${link}?edit=${id}`).expect(404);
  await admin.post(`/admin/data/program/${id}/publish`).type("form").send({ ...changed, program_type: "business" }).expect(422);
  await visitor.get(otherPath).expect(200);
  const kept = await ctx.db("program").where({ program_id: id }).first();
  assert.equal(kept.is_published, false);
  assert.equal(kept.description, changed.description);
  const history = await ctx.db("content_version").where({ program_id: id });
  assert.ok(history.length >= 2);
  const deletionAudit = await ctx.db("audit_log").where({ table_name: "program", record_id: id, action: "delete" }).first();
  assert.equal(deletionAudit.user_id, creds.adminB.userId);
  assert.equal(deletionAudit.details.request_id, secondId);

  const [project] = await ctx.db("program").insert({
    program_name: "Field test project", program_type: "project", pillar_id: pillar.pillar_id,
    province_id: province.province_id, latitude: -8.77, longitude: 160.70,
    location_name: "Auki", description: "A project.", is_published: true,
  }).returning("program_id");
  assert.doesNotMatch((await admin.get(link).expect(200)).text, /Field test project/);
  await admin.get(`${link}?edit=${project.program_id}`).expect(404);
  await admin.post(`${link}/${project.program_id}/request-deletion`).type("form").send({ _csrf: form._csrf }).expect(404);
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
