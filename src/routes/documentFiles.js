// Accountability document FILES: staff upload a PDF, visitors open or download it, and anyone can
// download every published document for a year as one ZIP.
//
//   POST /admin/documents/upload           admin/editor. Body = the PDF itself (Content-Type
//                                          application/pdf, CSRF token in the X-CSRF-Token header), sent by
//                                          public/js/doc-upload.js from the Records & lists document form.
//                                          Answers { path: "/files/<uuid>.pdf" }; the form puts it in File.
//   GET  /files/<uuid>.pdf                 the uploaded PDF. Visitors only get it while a PUBLISHED document
//                                          row points at it; signed-in staff can open unpublished ones too.
//   GET  /financial-reports/download?year= ZIP of the year's published reports and filings plus the
//                                          standing records (registration, trustees, policies), with a
//                                          README.txt listing everything (and any outside links).
//
// Files live in the same private store as field photos (S3 in production, var/ locally) under docs/.
// WHY a new name per upload: a replaced file never shows a cached old copy, and the old file is kept
// (the row's earlier path still works for anyone who saved the link).
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const express = require("express");
const { requireRole, requireCsrf } = require("../middleware/auth");
const { getFinancialReport } = require("../services/financialReports");
const { createZip } = require("../services/zip");

const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024; // nginx allows a little more (.platform/nginx/conf.d/upload-size.conf)
const FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.pdf$/;
const STAFF_ROLES = ["admin", "editor", "viewer"];

// A file name people can read: "Annual report 2025 (sample).pdf". No slashes, quotes or control characters.
const safeFileName = (title) => `${String(title).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "document"}.pdf`;
const contentDisposition = (type, fileName) =>
  `${type}; filename="${fileName.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;

function createDocumentFilesRouter({ db, csrf, storage, publicDir, now = () => Date.now() }) {
  const router = express.Router();
  const write = requireRole("admin", "editor");
  const checkCsrf = requireCsrf(csrf);

  router.post(
    "/admin/documents/upload",
    write,
    (req, res, next) => {
      req.body = { _csrf: req.get("x-csrf-token") }; // the body is the PDF, so the token comes in a header
      next();
    },
    checkCsrf,
    express.raw({ type: "application/pdf", limit: MAX_DOCUMENT_BYTES }),
    async (req, res) => {
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length < 5 || body.toString("latin1", 0, 5) !== "%PDF-") {
        return res.status(400).json({ error: "That file is not a PDF. Save the document as PDF and try again." });
      }
      const file = `${crypto.randomUUID()}.pdf`;
      try {
        await storage.put({ key: `docs/${file}`, body, contentType: "application/pdf" });
      } catch {
        return res.status(503).json({ error: "File storage is not available right now. Try again later." });
      }
      res.status(201).json({ ok: true, path: `/files/${file}`, bytes: body.length });
    }
  );
  // Too big (express.raw) or any other error on this route: answer in JSON so the form can show it.
  router.use("/admin/documents/upload", (err, req, res, next) => {
    if (err?.type === "entity.too.large") return res.status(413).json({ error: `The PDF is too big. The limit is ${MAX_DOCUMENT_BYTES / 1024 / 1024} MB.` });
    next(err);
  });

  router.get("/files/:file", async (req, res, next) => {
    const m = FILE_RE.exec(req.params.file);
    if (!m) return next();
    try {
      const filePath = `/files/${m[0]}`;
      const isStaff = Boolean(req.user && STAFF_ROLES.includes(req.user.role_name));
      const row = await db("document").where({ file_path: filePath }).modify((q) => { if (!isStaff) q.where({ is_published: true }); })
        .orderBy([{ column: "is_published", order: "desc" }, { column: "document_id", order: "desc" }]).first("title");
      if (!row) return next();
      const obj = await storage.get({ key: `docs/${m[0]}` });
      if (!obj) return next();
      res.set("Content-Type", "application/pdf");
      res.set("Content-Disposition", contentDisposition(req.query.download === "1" ? "attachment" : "inline", safeFileName(row.title)));
      res.set("Cache-Control", "private, no-store"); // unpublishing takes effect at once
      res.send(obj.body);
    } catch (err) {
      next(err);
    }
  });

  // Reads one published document's bytes, or null when it is an outside link or the file is missing.
  async function readDocument(href) {
    const uploaded = /^\/files\/(.+)$/.exec(href);
    if (uploaded && FILE_RE.test(uploaded[1])) return (await storage.get({ key: `docs/${uploaded[1]}` }))?.body ?? null;
    if (/^\/(docs|assets)\//.test(href)) {
      const root = path.resolve(publicDir);
      const target = path.resolve(root, `.${href}`);
      if (!target.startsWith(root + path.sep)) return null;
      try {
        return await fs.readFile(target);
      } catch {
        return null;
      }
    }
    return null;
  }

  router.get("/financial-reports/download", async (req, res, next) => {
    try {
      const report = await getFinancialReport(db, req.query.year, new Date(now()));
      if (!report.year) return next();
      const year = report.year;
      const yearLabel = report.yearToDate ? `${year} (year to date)` : String(year);
      const files = [];
      const listed = [];
      const used = new Set();
      const parts = [[`1 Reports and filings ${year}`, report.annualSections], ["2 Registration and governance", report.disclosureSections]];
      for (const [folder, sections] of parts) {
        for (const section of sections) {
          for (const doc of section.documents) {
            const data = await readDocument(doc.href);
            if (!data) {
              listed.push(`- ${section.title}: ${doc.title}  (online only: ${/^https:/.test(doc.href) ? doc.href : "file not found"})`);
              continue;
            }
            let name = `${folder}/${section.title}/${safeFileName(doc.title)}`;
            for (let n = 2; used.has(name); n += 1) name = `${folder}/${section.title}/${safeFileName(`${doc.title} (${n})`)}`;
            used.add(name);
            files.push({ name, data });
            listed.push(`- ${name}`);
          }
        }
      }
      const generated = new Date(now());
      const readme = [
        "Solomon Rise and Care Association",
        "PO Box 739, Honiara, Solomon Islands. Charitable trust CT 134 of 2026 (Charitable Trusts Act).",
        "",
        `Public financial documents for ${yearLabel}, downloaded from the Yearly financial reports page`,
        `on ${generated.toISOString().slice(0, 10)}. Only documents published on the website are included.`,
        ...(report.hasSample ? ["", "NOTE: documents whose title ends in \"(sample)\" are INVENTED sample documents for a demonstration,", "not real records of the association."] : []),
        ...(report.yearToDate ? ["", `${year} is not finished yet: the annual report and financial statements follow after the year closes.`] : []),
        "",
        "Contents:",
        ...(listed.length ? listed : ["- (no documents are published for this year yet)"]),
        "",
      ].join("\r\n");
      files.unshift({ name: "README.txt", data: Buffer.from(readme, "utf8") });
      res.set("Content-Type", "application/zip");
      res.set("Content-Disposition", contentDisposition("attachment", `SRCA financial documents ${year}.zip`.replace(/ /g, "-")));
      res.set("Cache-Control", "no-store");
      res.send(createZip(files, generated));
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { createDocumentFilesRouter, MAX_DOCUMENT_BYTES, safeFileName };
