"use strict";

// Accountability document files (src/routes/documentFiles.js): staff upload a PDF from Records & lists,
// visitors can open or download it only once the document is published, and the yearly ZIP holds the
// published documents with a README. Runs on a real PostgreSQL with a throwaway local file store.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const request = require("supertest");
const { generateSync } = require("otplib");
const { startTestDatabase } = require("./helpers/testdb");
const { makeTestApp, extractToken } = require("./helpers/app");
const { createPasswords } = require("../src/services/passwords");
const { createLocalStorage } = require("../src/services/photoStorage");
const { createZip } = require("../src/services/zip");

const PW = "correct horse battery staple";
const PDF = Buffer.from("%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n", "latin1");
let testDb, ctx, dir, editor, viewer;

async function signIn(role) {
  const roleRow = await ctx.db("role").where({ role_name: role }).first("role_id");
  const email = `docs-${role}@example.test`;
  await ctx.db("staff_user").insert({ email, first_name: "Doc", last_name: role, role_id: roleRow.role_id, password_hash: await createPasswords({ cost: 4 }).hash(PW) });
  const agent = request.agent(ctx.app);
  const login = await agent.get("/login");
  await agent.post("/login").type("form").send({ _csrf: extractToken(login.text), email, password: PW });
  const page = await agent.get("/mfa/setup");
  const secret = page.text.match(/class="secret">([A-Z2-7 ]+)</)[1].replace(/ /g, "");
  const done = await agent.post("/mfa/setup").type("form").send({ _csrf: extractToken(page.text), code: generateSync({ secret, epoch: ctx.clock.t / 1000 }) });
  assert.equal(done.status, 303);
  return agent;
}

const upload = async (agent, body, { token, type = "application/pdf" } = {}) => {
  const csrf = token ?? extractToken((await agent.get("/admin/data/document")).text);
  return agent.post("/admin/documents/upload").set("Content-Type", type).set("X-CSRF-Token", csrf).send(body);
};

test.before(async () => {
  testDb = await startTestDatabase();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "srca-docs-"));
  ctx = makeTestApp(testDb.env, { bcryptCost: 4, loginRateLimit: { max: 1000, windowMs: 1000 }, loginAccountRateLimit: { max: 1000, windowMs: 1000 } },
    { photoStorage: createLocalStorage({ dir }) });
  editor = await signIn("editor");
  viewer = await signIn("viewer");
});

test.after(async () => {
  await ctx?.app.locals.mailer?.idle();
  ctx?.app.locals.sessionStore?.close();
  await ctx?.db.destroy();
  await testDb?.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the document form offers a PDF upload; only editors/admins can upload, with a CSRF token, and only PDFs", async () => {
  const form = await editor.get("/admin/data/document");
  assert.match(form.text, /data-doc-upload/);
  assert.match(form.text, /<script src="\/js\/doc-upload\.js\?v=1" defer><\/script>/);
  assert.match(form.text, /File: upload a PDF, or paste a public HTTPS link/);

  assert.equal((await upload(viewer, PDF)).status, 403);
  assert.equal((await upload(editor, PDF, { token: "wrong" })).status, 403);
  assert.equal((await request(ctx.app).post("/admin/documents/upload").set("Content-Type", "application/pdf").send(PDF)).status, 303 /* to sign in */);
  const notPdf = await upload(editor, Buffer.from("<html>hello</html>"));
  assert.equal(notPdf.status, 400);
  assert.match(notPdf.body.error, /not a PDF/);
  const tooBig = await upload(editor, Buffer.concat([PDF, Buffer.alloc(20 * 1024 * 1024)]));
  assert.equal(tooBig.status, 413);
  assert.match(tooBig.body.error, /too big/);
});

test("an uploaded PDF is private until its document is published, then opens and downloads with a readable name", async () => {
  const up = await upload(editor, PDF);
  assert.equal(up.status, 201);
  assert.match(up.body.path, /^\/files\/[0-9a-f-]{36}\.pdf$/);
  const filePath = up.body.path;
  const visitor = request(ctx.app);
  assert.equal((await visitor.get(filePath)).status, 404, "no document row points at it yet");

  const type = await ctx.db("doc_type").where({ type_name: "Annual report" }).first("doc_type_id");
  const token = extractToken((await editor.get("/admin/data/document")).text);
  const row = { _csrf: token, title: "Annual report 2025", doc_type_id: type.doc_type_id, period_year: "2025", file_path: filePath };
  await editor.post("/admin/data/document").type("form").send(row).expect(201);
  const doc = await ctx.db("document").where({ file_path: filePath }).first("document_id");

  assert.equal((await visitor.get(filePath)).status, 404, "unpublished: hidden from visitors");
  const staffCopy = await viewer.get(filePath);
  assert.equal(staffCopy.status, 200, "staff can check an unpublished file");
  assert.match(staffCopy.headers["content-type"], /application\/pdf/);
  const list = await editor.get("/admin/data/document");
  assert.match(list.text, new RegExp(`href="${filePath}" target="_blank" rel="noopener">Open`));

  await editor.post(`/admin/data/document/${doc.document_id}`).type("form").send({ ...row, is_published: "1" }).expect(200);
  const open = await visitor.get(filePath);
  assert.equal(open.status, 200);
  assert.ok(Buffer.from(open.body).equals(PDF));
  assert.match(open.headers["content-disposition"], /^inline; filename="Annual report 2025\.pdf"/);
  assert.equal(open.headers["cache-control"], "private, no-store");
  assert.match((await visitor.get(`${filePath}?download=1`)).headers["content-disposition"], /^attachment;/);

  const page = await visitor.get("/financial-reports?year=2025");
  assert.match(page.text, new RegExp(`<a href="${filePath}">Annual report 2025</a>`));
  assert.match(page.text, new RegExp(`href="${filePath}" download="Annual report 2025\\.pdf">Download`));
  assert.match(page.text, /href="\/financial-reports\/download\?year=2025">Download all 2025 documents \(ZIP\)/);

  await editor.post(`/admin/data/document/${doc.document_id}`).type("form").send(row).expect(200);
  assert.equal((await visitor.get(filePath)).status, 404, "unpublished again: hidden at once");
  assert.equal((await visitor.get("/files/not-a-uuid.pdf")).status, 404);
});

test("Download all (ZIP) holds the year's published documents, standing records and a README", async () => {
  const types = Object.fromEntries((await ctx.db("doc_type").select("type_name", "doc_type_id")).map((t) => [t.type_name, t.doc_type_id]));
  await ctx.db("document").insert([
    { title: "Statement of receipts and payments 2025", doc_type_id: types["Reviewed financial statements"], period_year: 2025, file_path: "/assets/sample-docs/financial-statements-2025.pdf", is_published: true },
    { title: "Trust deed and rules", doc_type_id: types.Bylaws, period_year: null, file_path: "/assets/sample-docs/trust-deed-and-rules.pdf", is_published: true },
    { title: "Conflict of interest policy", doc_type_id: types["Conflict of interest policy"], period_year: null, file_path: "https://example.test/coi.pdf", is_published: true },
    { title: "Draft annual return", doc_type_id: types["Annual regulatory filing"], period_year: 2025, file_path: "/assets/sample-docs/annual-return-2026.pdf", is_published: false },
  ]);
  const res = await request(ctx.app).get("/financial-reports/download?year=2025").buffer(true).parse((r, cb) => {
    const chunks = [];
    r.on("data", (c) => chunks.push(c));
    r.on("end", () => cb(null, Buffer.concat(chunks)));
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-type"], "application/zip");
  assert.match(res.headers["content-disposition"], /attachment; filename="SRCA-financial-documents-2025\.zip"/);
  const zip = res.body;
  assert.equal(zip.toString("latin1", 0, 2), "PK");
  const names = [];
  for (let i = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); i !== -1; i = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), i + 4)) {
    names.push(zip.toString("utf8", i + 46, i + 46 + zip.readUInt16LE(i + 28)));
  }
  assert.deepEqual(names, [
    "README.txt",
    "1 Reports and filings 2025/Financial statements/Statement of receipts and payments 2025.pdf",
    "2 Registration and governance/Trust deed and policies/Trust deed and rules.pdf",
  ]);
  assert.ok(!names.some((n) => /Draft annual return|Conflict of interest/.test(n)), "unpublished and outside links are not files in the ZIP");
  const readme = zip.toString("utf8", 30 + "README.txt".length, 30 + "README.txt".length + zip.readUInt32LE(22));
  assert.match(readme, /Public financial documents for 2025/);
  assert.match(readme, /Conflict of interest policy  \(online only: https:\/\/example\.test\/coi\.pdf\)/);
  assert.doesNotMatch(readme, /Draft annual return/);
  assert.equal((await request(ctx.app).get("/financial-reports/download?year=1999")).status, 200, "unknown year falls back to the default year");
});

test("createZip writes a ZIP that a standard reader opens byte for byte (UTF-8 names too)", (t) => {
  // Python's zipfile checks every CRC and size (Finder and Windows read these files the same way).
  let python = true;
  try { execFileSync("python3", ["-I", "-c", "import zipfile"], { stdio: "ignore" }); } catch { python = false; }
  if (!python) return t.skip("python3 is not installed");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "srca-zip-"));
  try {
    const files = [{ name: "README.txt", data: Buffer.from("hello\r\n") }, { name: "a folder/Report (sample) é.pdf", data: PDF }];
    const zipPath = path.join(work, "t.zip");
    fs.writeFileSync(zipPath, createZip(files, new Date(2026, 11, 3, 10, 30)));
    const script = "import sys,zipfile,json\nz=zipfile.ZipFile(sys.argv[1])\nprint(json.dumps({'bad': z.testzip(), 'files': {n: z.read(n).hex() for n in z.namelist()}}))";
    const out = JSON.parse(execFileSync("python3", ["-I", "-c", script, zipPath]).toString());
    assert.equal(out.bad, null);
    assert.deepEqual(out.files, Object.fromEntries(files.map((f) => [f.name, f.data.toString("hex")])));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});
