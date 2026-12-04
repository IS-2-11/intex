"use strict";

// On-page Site editor: admins only, drafts never change the public site, a DIFFERENT admin must
// approve, **bold** / [links](url) render safely, and no HTML from staff ever reaches the page.

// These tests cover the two-admin rule, so they turn it on (it is off by default since 12-03).
process.env.SITE_REQUIRE_SECOND_ADMIN = "1";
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

test("new paragraphs are previewed privately and published only on their own page", async () => {
  const author = await signIn(creds.adminA);
  const reviewer = await signIn(creds.adminB);
  const visitor = request(ctx.app);
  const page = await author.get("/privacy?edit=privacy").expect(200);
  assert.match(page.text, /data-se-cmd="add-text"/);
  assert.match(page.text, /data-se-extra="privacy.extra.page."/);
  const footer = await author.get("/privacy?edit=footer").expect(200);
  assert.doesNotMatch(footer.text, /data-se-cmd="add-text"/);
  const token = extractToken(page.text);
  const paragraphs = {
    "privacy.extra.page.p-123-first": "First **added** paragraph.",
    "privacy.extra.page.p-124-second": "Second added paragraph.",
  };
  await author.post("/admin/site-editor/save").type("form").send({
    _csrf: token, group: "privacy", return: "/privacy", changes: JSON.stringify(paragraphs),
  }).expect(303);
  assert.doesNotMatch((await visitor.get("/privacy")).text, /Second added paragraph/);
  const preview = await reviewer.get("/privacy?preview=1").expect(200);
  assert.match(preview.text, /<p>First <strong>added<\/strong> paragraph.<\/p><p>Second added paragraph.<\/p>/);

  await author.post("/admin/site-editor/privacy/submit").type("form").send({ _csrf: token }).expect(303);
  const review = await reviewer.get("/admin/site-editor/privacy").expect(200);
  await reviewer.post("/admin/site-editor/privacy/approve").type("form").send({ _csrf: extractToken(review.text) }).expect(303);
  assert.match((await visitor.get("/privacy")).text, /Second added paragraph/);
  assert.doesNotMatch((await visitor.get("/accessibility")).text, /Second added paragraph/);
});

test("inquiry form settings are reviewed, validated and keep historical answers after question removal", async () => {
  const author = await signIn(creds.adminA);
  const reviewer = await signIn(creds.adminB);
  const staff = await signIn(creds.editor);
  const voter = request.agent(ctx.app);
  const builder = "/admin/site-editor/inquiry-form";
  const area = "/admin/site-editor/inquire";
  const editorPage = await author.get(builder + "/edit").expect(200);
  assert.match(editorPage.text, /Add field/);
  assert.match(editorPage.text, /Back to <\/span>All forms/);
  assert.doesNotMatch(editorPage.text, /aria-label="Visitor forms"/);
  await staff.get(builder).expect(403);
  await staff.get(builder + "/edit").expect(403);
  const token = extractToken(editorPage.text);
  await author.post(builder).type("form").send({
    _csrf: token, action: "built-in", show_state_region: "1", show_giving_range: "1", show_newsletter: "1",
    label_message: "Tell us about your inquiry",
  }).expect(303);
  const label = "Can your team attend a call?";
  const savedField = await author.post(builder).type("form").send({
    _csrf: token, action: "save", label, type: "yes_no", required: "1",
  }).expect(303);
  assert.equal(savedField.headers.location, builder + "/edit?saved=1");
  assert.doesNotMatch((await voter.get("/inquire").expect(200)).text, /attend a call/);
  const draft = await reviewer.get("/inquire?preview=1").expect(200);
  assert.match(draft.text, /Can your team attend a call/);
  assert.match(draft.text, /Tell us about your inquiry/);
  assert.doesNotMatch(draft.text, /name="phone"/);
  const field = draft.text.match(/name="(question_[0-9a-f]{12})"/)[1];

  async function approveDraft() {
    await author.post(area + "/submit").type("form").send({ _csrf: token }).expect(303);
    const review = await reviewer.get(area).expect(200);
    assert.match(review.text, /Inquiry form fields/);
    await reviewer.post(area + "/approve").type("form").send({ _csrf: extractToken(review.text) }).expect(303);
  }
  await approveDraft();
  assert.match((await voter.get("/contact").expect(200)).text, /Can your team attend a call/);
  const publicForm = await voter.get("/inquire").expect(200);
  assert.doesNotMatch(publicForm.text, /name="phone"/);
  const record = async (table, column) => (await ctx.db(table).first(column))[column];
  const form = {
    _csrf: extractToken(publicForm.text), inquiry_type: (await ctx.db("inquiry_type").where({ type_name: "Other" }).first()).inquiry_type_id,
    first_name: "Test", last_name: "Visitor", email: "inquiry-form-editor@example.test", individual: "on",
    phone: "invalid hidden input", country: await record("country", "country_id"), pillar: await record("pillar", "pillar_id"),
    support: await record("support_type", "support_type_id"), message: "I have an inquiry.", consent: "on",
  };
  ctx.clock.t += 5000;
  const invalid = await voter.post("/inquire").type("form").send(form).expect(422);
  assert.match(invalid.text, /Please answer this question/);
  await voter.post("/inquire").type("form").send({ ...form, [field]: "Not an option" }).expect(422);
  await voter.post("/inquire").type("form").send({ ...form, [field]: "Yes" }).expect(303);
  const inquiry = await ctx.db("inquiry").join("contact", "inquiry.contact_id", "contact.contact_id")
    .where("contact.email", form.email).first("inquiry.inquiry_id", "inquiry.custom_answers", "contact.phone");
  assert.equal(inquiry.phone, null);
  assert.deepEqual(inquiry.custom_answers, [{ label, answer: "Yes", questionId: field.slice("question_".length) }]);

  await author.post(builder).type("form").send({
    _csrf: token, action: "remove", question_id: field.slice("question_".length),
  }).expect(303);
  assert.match((await voter.get("/inquire").expect(200)).text, /Can your team attend a call/);
  await approveDraft();
  assert.doesNotMatch((await voter.get("/inquire").expect(200)).text, /Can your team attend a call/);
  const crm = await staff.get(`/admin/inquiries/${inquiry.inquiry_id}`).expect(200);
  assert.match(crm.text, /Can your team attend a call\?<\/strong>/);
  assert.match(crm.text, />Yes<\/dd>/);
});

test("the Form editor lists shared and standalone forms, with new forms private until approved", async () => {
  const author = await signIn(creds.adminA);
  const reviewer = await signIn(creds.adminB);
  const visitor = request.agent(ctx.app);
  const builder = "/admin/site-editor/inquiry-form";
  const area = "/admin/site-editor/inquire";
  const title = "Volunteer orientation";
  const path = "/inquire/forms/volunteer-orientation";
  const slug = path.split("/").pop();
  const listing = await author.get(builder).expect(200);
  assert.match(listing.text, /Inquiry and Contact pages share this form/);
  assert.match(listing.text, /Add form/);
  assert.match(listing.text, /href="\/admin\/site-editor\/inquiry-form\/edit">Edit form/);
  assert.doesNotMatch(listing.text, /data-layout-canvas|Save question draft/);
  assert.match(listing.text, /inquiry-form" aria-current="page">Form editor/);
  const csrf = extractToken(listing.text);
  const saved = await author.post(builder).type("form").send({ _csrf: csrf, action: "create-form", title }).expect(303);
  assert.equal(saved.headers.location, builder + "/edit?form=" + slug + "&saved=1");
  const bookmark = await author.get(builder + "?form=" + slug).expect(302);
  assert.equal(bookmark.headers.location, builder + "/edit?form=" + slug);
  const managing = await author.get(saved.headers.location).expect(200);
  assert.match(managing.text, /Volunteer orientation/);
  assert.match(managing.text, /Draft saved/);
  assert.doesNotMatch(managing.text, /aria-label="Visitor forms"/);
  const updatedListing = await author.get(builder).expect(200);
  assert.match(updatedListing.text, /Draft only/);
  const editLink = updatedListing.text.includes(builder + "/edit?form=" + slug);
  assert.ok(editLink);
  await visitor.get(path).expect(404);
  await visitor.get(path + "?preview=1").expect(404);
  const preview = await reviewer.get(path + "?preview=1").expect(200);
  assert.match(preview.text, /<h1>Volunteer orientation<\/h1>/);
  assert.match(preview.text, /type="submit" disabled>Send message/);

  await author.post(builder).type("form").send({
    _csrf: csrf, action: "save", form_slug: slug, label: "What days are you available?", type: "text", required: "1",
  }).expect(303);
  assert.doesNotMatch((await reviewer.get("/inquire?preview=1").expect(200)).text, /What days are you available/);
  await author.post(area + "/submit").type("form").send({ _csrf: csrf }).expect(303);
  const review = await reviewer.get(area).expect(200);
  assert.match(review.text, /Form title: Volunteer orientation/);
  await reviewer.post(area + "/approve").type("form").send({ _csrf: extractToken(review.text) }).expect(303);
  const live = await visitor.get(path).expect(200);
  assert.match(live.text, /What days are you available/);
  assert.ok(live.text.includes(`method="post" action="${path}"`));
  assert.doesNotMatch((await visitor.get("/contact").expect(200)).text, /What days are you available/);
  const name = live.text.match(/name="(question_[0-9a-f]{12})"/)[1];
  const fieldId = async (table, column) => (await ctx.db(table).first(column))[column];
  ctx.clock.t += 5000;
  await visitor.post(path).type("form").send({
    _csrf: extractToken(live.text), inquiry_type: (await ctx.db("inquiry_type").where({ type_name: "Other" }).first()).inquiry_type_id,
    first_name: "Test", last_name: "Volunteer", email: "standalone-form@example.test", individual: "on",
    country: await fieldId("country", "country_id"), pillar: await fieldId("pillar", "pillar_id"),
    support: await fieldId("support_type", "support_type_id"), message: "I am interested.", consent: "on", [name]: "Monday",
  }).expect(303);
  const row = await ctx.db("inquiry").where({ source_page: path }).first("custom_answers");
  assert.equal(row.custom_answers[0].answer, "Monday");
});

test("form layout drafts reorder and resize fields, remove optional widgets, and keep core fields", async () => {
  const author = await signIn(creds.adminA);
  const reviewer = await signIn(creds.adminB);
  const visitor = request(ctx.app);
  const builder = "/admin/site-editor/inquiry-form";
  const area = "/admin/site-editor/inquire";
  const formSlug = "layout-test";
  const path = "/inquire/forms/" + formSlug;
  const index = await author.get(builder).expect(200);
  const _csrf = extractToken(index.text);
  await author.post(builder).type("form").send({ _csrf, action: "create-form", title: "Layout test" }).expect(303);
  await author.post(builder).type("form").send({ _csrf, action: "save", form_slug: formSlug,
    label: "Your preferences", type: "textarea" }).expect(303);

  const form = await author.get(builder + "/edit?form=" + formSlug).expect(200);
  assert.match(form.text, /Save layout draft/);
  assert.match(form.text, /data-drag-handle draggable="true"/);
  const layoutToken = (html) => html.match(/name="layout_token" value="([^"]+)"/)[1];
  const widgetKeys = [...form.text.matchAll(/name="field_order" value="([^"]+)"/g)].map((match) => match[1]);
  const customKey = widgetKeys.find((key) => key.startsWith("question_"));
  const layout = { _csrf, action: "layout", form_slug: formSlug, layout_token: layoutToken(form.text),
    form_width: "wide", width_message: "two-thirds", height_message: "tall", width_email: "third",
    field_order: ["message", "email", "message", "unknown", ...widgetKeys.filter((key) => !["message", "email"].includes(key))] };
  await author.post(builder).type("form").send({ ...layout, remove_widget: "consent" }).expect(422);
  await author.post(builder).type("form").send({ ...layout, remove_widget: "phone" }).expect(303);
  await author.post(builder).type("form").send(layout).expect(422);

  const preview = (await reviewer.get(path + "?preview=1").expect(200)).text;
  const fieldNames = (html) => [...html.matchAll(/data-inquiry-field="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(fieldNames(preview).slice(0, 2), ["message", "email"]);
  assert.ok(fieldNames(preview).includes("consent") && fieldNames(preview).includes(customKey));
  assert.ok(!fieldNames(preview).includes("phone") && !fieldNames(preview).includes("unknown"));
  assert.match(preview, /inquiry-form-width--wide/);
  assert.match(preview, /inquiry-widget--two-thirds" data-inquiry-field="message"/);
  assert.match(preview, /inquiry-textarea--tall/);

  const after = (await author.get(builder + "/edit?form=" + formSlug).expect(200)).text;
  assert.match(after, /name="restore_widget" value="phone"/);
  await author.post(builder).type("form").send({ ...layout, layout_token: layoutToken(after), remove_widget: customKey }).expect(303);
  await visitor.get(path).expect(404);
  await author.post(area + "/submit").type("form").send({ _csrf }).expect(303);
  const review = await reviewer.get(area).expect(200);
  assert.match(review.text, /Form width: Wide/);
  assert.match(review.text, /Message \(Two thirds, Tall height\)/);
  await reviewer.post(area + "/approve").type("form").send({ _csrf: extractToken(review.text) }).expect(303);
  const live = (await visitor.get(path).expect(200)).text;
  assert.deepEqual(fieldNames(live).slice(0, 2), ["message", "email"]);
  assert.ok(!fieldNames(live).includes(customKey) && !fieldNames(live).includes("phone"));
  assert.ok(fieldNames((await visitor.get("/inquire").expect(200)).text).includes("message"));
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

// 12-04 walkthrough: the editor bar goes to the page's own review screen; with the second-admin rule off an
// admin publishes in one step; History can restore an earlier published version or the original text.
test("one-step publish, review link from the editor bar, and restore from history", async () => {
  const before = process.env.SITE_REQUIRE_SECOND_ADMIN;
  process.env.SITE_REQUIRE_SECOND_ADMIN = "0";
  try {
    const a = await signIn(creds.adminA);
    const edit = await a.get("/project-board?edit=project-board");
    assert.match(edit.text, /href="\/admin\/site-editor\/project-board">Done editing: review and publish</);
    const csrf = extractToken(edit.text);
    const save = (text) => a.post("/admin/site-editor/save").type("form").send({
      _csrf: csrf, return: "/project-board", group: "project-board", changes: JSON.stringify({ "project-board.hero.title": text }),
      originals: JSON.stringify({ "project-board.hero.title": "University Project Board" }),
    });
    const live = async () => (await request(ctx.app).get("/project-board")).text;

    await save("This is a test");
    const review = await a.get("/admin/site-editor/project-board");
    assert.match(review.text, />Publish now</);
    const p1 = await a.post("/admin/site-editor/project-board/publish-now").type("form").send({ _csrf: csrf });
    assert.equal(p1.status, 303);
    assert.equal(p1.headers.location, "/admin/site-editor/project-board?done=approved");
    assert.match(await live(), /This is a test/);

    await save("Second wording");
    await a.post("/admin/site-editor/project-board/publish-now").type("form").send({ _csrf: csrf });
    assert.match(await live(), /Second wording/);

    // History: the earlier published version can be restored (as a draft first).
    const hist = await a.get("/admin/site-editor/project-board");
    assert.match(hist.text, /Published \(live now\)/);
    assert.match(hist.text, /data-confirm="Restore version 1/);
    const r1 = await a.post("/admin/site-editor/project-board/restore/1").type("form").send({ _csrf: csrf });
    assert.equal(r1.headers.location, "/admin/site-editor/project-board?done=restored");
    assert.match(await live(), /Second wording/); // a restore is only a draft
    await a.post("/admin/site-editor/project-board/publish-now").type("form").send({ _csrf: csrf });
    assert.match(await live(), /This is a test/);

    // Restore the original text: every edit is undone once it is published.
    await a.post("/admin/site-editor/project-board/restore/0").type("form").send({ _csrf: csrf });
    assert.match((await a.get("/admin/site-editor/project-board")).text, /Back to the original text/);
    await a.post("/admin/site-editor/project-board/publish-now").type("form").send({ _csrf: csrf });
    const after = await live();
    assert.doesNotMatch(after, /This is a test/);
    assert.match(after, /University Project Board/);

    // Unknown versions are refused; with the rule on, publish-now is refused too.
    assert.equal((await a.post("/admin/site-editor/project-board/restore/999").type("form").send({ _csrf: csrf })).status, 303);
    process.env.SITE_REQUIRE_SECOND_ADMIN = "1";
    await save("Needs a second admin");
    await a.post("/admin/site-editor/project-board/publish-now").type("form").send({ _csrf: csrf });
    assert.doesNotMatch(await live(), /Needs a second admin/);
  } finally {
    process.env.SITE_REQUIRE_SECOND_ADMIN = before;
  }
});
