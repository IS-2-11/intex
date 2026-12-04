// Yearly financial reports: data for the public /financial-reports page (also served at /accountability).
// Reads only aggregate `spending` rows (summed per year, category and pillar, in whole cents as BigInt so
// totals never pick up floating-point rounding) and PUBLISHED `document` rows. Documents are grouped
// into annual sections (reports, statements, filings for the selected year) and standing disclosures
// (registration, policies...: period_year is NULL, so they show for every year).
// publicDocumentUrl() is also used by the Records & lists editor: a document link must be a public
// https:// URL (no username/password) or a PDF under /docs/ or /assets/, so a javascript: or other
// unsafe link can never be published.
"use strict";

// Section titles and wording follow SR&C's real setting: a charitable trust registered in the Solomon
// Islands (Charitable Trusts Act, Cap. 55), cash-based accounts, an annual return to the Registrar
// after each annual general meeting. It is NOT a US 501(c)(3), so US terms (Form 990, IRS determination
// letter, executive compensation) are not shown. The doc_type names in the database are unchanged (no
// migration needed); older US type names are still listed in `types` so any row using them keeps its
// section, and TYPE_LABELS gives each type the name visitors see.
const ANNUAL_SECTIONS = [
  { title: "Annual reports", types: ["Annual report"], description: "What we did in the year, with a summary of the money." },
  { title: "Financial statements", types: ["Financial", "Audited financial statements", "Reviewed financial statements"],
    description: "Money received and money paid out in the year (our accounts are kept on a cash basis), with the reviewer's or auditor's report when there is one." },
  { title: "Registrar filings", types: ["Annual regulatory filing", "Form 990", "Form 990-EZ", "Form 990-PF", "Form 990-N", "Form 990-T"],
    description: "The annual return filed with the Registrar under the Charitable Trusts Act after each annual general meeting." },
];

const DISCLOSURE_SECTIONS = [
  { title: "Registration", types: ["Registration and tax status", "Tax exemption application", "Tax exemption letter and correspondence"],
    description: "Our incorporation as a charitable trust and any tax registration with the Inland Revenue Division.", statusLink: true },
  { title: "Trustees and committee", types: ["Board roster and affiliations"], description: "The people responsible for the trust and their other roles." },
  { title: "Trust deed and policies", types: ["Bylaws", "Governance", "Conflict of interest policy", "Executive compensation policy", "Financial policy and internal controls", "Expense reimbursement policy", "Whistleblower policy"],
    description: "Our rules, how spending is approved, conflicts of interest, staff pay, reimbursements, and how to raise a concern." },
  { title: "Donor reporting", types: ["Use of funds and donor reporting", "Candid profile"], description: "How donated money was used, including Church tuition funds." },
];

// The name shown above each document link (the doc_type name if it is not listed here).
const TYPE_LABELS = {
  "Annual regulatory filing": "Annual return to the Registrar",
  // Older US type names (kept in the database): shown as a plain "Annual filing".
  "Form 990": "Annual filing", "Form 990-EZ": "Annual filing", "Form 990-PF": "Annual filing", "Form 990-N": "Annual filing", "Form 990-T": "Annual filing",
  Financial: "Financial report",
  "Audited financial statements": "Audited statement",
  "Reviewed financial statements": "Independently reviewed statement",
  "Registration and tax status": "Registration",
  "Tax exemption application": "Tax registration",
  "Tax exemption letter and correspondence": "Tax correspondence",
  "Board roster and affiliations": "Trustees and committee",
  Bylaws: "Trust deed and rules",
  "Executive compensation policy": "Staff pay policy",
  "Financial policy and internal controls": "Spending approval and controls",
  "Whistleblower policy": "Raising concerns policy",
  "Use of funds and donor reporting": "Donor report",
};
const typeLabel = (typeName) => TYPE_LABELS[typeName] || typeName;

function groupDocuments(sections, documents) {
  const labelled = documents.map((document) => ({ ...document, type_label: typeLabel(document.type_name) }));
  const grouped = sections.map((section) => ({
    ...section,
    documents: labelled.filter((document) => section.types.includes(document.type_name)),
  }));
  const other = labelled.filter((document) => !sections.some((section) => section.types.includes(document.type_name)));
  if (other.length) grouped.push({ title: "Other public records", documents: other });
  return grouped;
}

// Sample documents (scripts/demo-extras.js) live under /assets/sample-docs/ and end in "(sample)".
// The public page says so at the top whenever one is shown.
const isSampleDocument = (document) => /\(sample\)$/i.test(document.title) && /^\/assets\/sample-docs\//.test(document.href || "");

// CRM documents reference an uploaded PDF (/files/<uuid>.pdf), a PDF in the site's static folders, or a public HTTPS URL.
function publicDocumentUrl(path) {
  const value = path.trim();
  // A PDF a staff member uploaded (src/routes/documentFiles.js).
  if (/^\/files\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf$/.test(value)) return value;
  if (/^\/?(?:docs|assets)\/(?:[a-z\d_-]+\/)*[a-z\d_-][a-z\d_.-]*\.pdf$/i.test(value)) {
    return `/${value.replace(/^\//, "")}`;
  }
  if (value.startsWith("https://")) {
    const url = URL.parse(value);
    if (url && !url.username && !url.password) return url.href;
  }
  return null;
}

// The year shown first is the LAST FINISHED year (an unfinished year has no annual report yet). The
// current year can still be chosen and is labelled "year to date". `now` is injectable for tests.
async function getFinancialReport(db, requestedYear, now = new Date()) {
  const currentYear = now.getUTCFullYear();
  const [spending, publishedDocuments] = await Promise.all([
    db("spending as s")
      .leftJoin("pillar as p", "p.pillar_id", "s.pillar_id")
      .select("s.fiscal_year as year", "s.category", "p.pillar_name")
      .sum({ cents: db.raw("(s.amount_usd * 100)::bigint") })
      .groupBy("s.fiscal_year", "s.category", "p.pillar_name")
      .orderBy([{ column: "cents", order: "desc" }, { column: "s.category" }, { column: "p.pillar_name" }]),
    db("document as d")
      .join("doc_type as t", "t.doc_type_id", "d.doc_type_id")
      .where("d.is_published", true)
      .where((query) => query.whereNotNull("d.period_year").orWhere("t.requires_reporting_year", false))
      .select("d.period_year as year", "d.title", "t.type_name", "d.file_path")
      .orderBy([{ column: "t.type_name" }, { column: "d.title" }, { column: "d.document_id" }]),
  ]);

  const documents = publishedDocuments.flatMap(({ file_path, ...document }) => {
    const href = publicDocumentUrl(file_path);
    return href ? [{ ...document, href }] : [];
  });
  const totalsByYear = new Map();
  for (const row of spending) {
    totalsByYear.set(row.year, (totalsByYear.get(row.year) ?? 0n) + BigInt(row.cents));
  }
  const disclosureDocuments = documents.filter((row) => row.year === null);
  const annualDocuments = documents.filter((row) => row.year !== null);
  const years = [...new Set([...totalsByYear.keys(), ...annualDocuments.map((row) => row.year)])].sort((a, b) => b - a);
  const year = years.find((item) => String(item) === requestedYear) ?? years.find((item) => item < currentYear) ?? years[0];
  const categories = spending.filter((row) => row.year === year);
  const totalsByArea = new Map();
  for (const row of categories) {
    const area = row.pillar_name || "Administration";
    totalsByArea.set(area, (totalsByArea.get(area) ?? 0n) + BigInt(row.cents));
  }
  const areas = Array.from(totalsByArea, ([label, cents]) => ({ label, cents }))
    .filter((area) => area.cents > 0n)
    .sort((a, b) => a.label.localeCompare(b.label));
  const annualSpending = years.filter((item) => totalsByYear.has(item))
    .map((item) => ({ year: item, cents: totalsByYear.get(item) }));
  const maxAnnualCents = annualSpending.reduce((max, row) => row.cents > max ? row.cents : max, 1n);
  const yearDocuments = annualDocuments.filter((row) => row.year === year);

  return {
    years, year, currentYear, categories, areas, annualSpending, maxAnnualCents,
    yearToDate: year >= currentYear,
    hasSample: documents.some(isSampleDocument),
    totalCents: totalsByYear.get(year) ?? 0n,
    annualSections: groupDocuments(ANNUAL_SECTIONS, yearDocuments),
    disclosureSections: groupDocuments(DISCLOSURE_SECTIONS, disclosureDocuments),
  };
}

// Staff "Financial reports" page (GET /admin/financial). One year at a time: spending by category
// compared with the year before, and a checklist of the annual documents for that year (published,
// saved but not published, or missing). Unlike the public page it also sees unpublished documents.
// The default year is the last finished year, the same year the Home to-do list checks.
async function getStaffFinancialOverview(db, requestedYear, now = new Date()) {
  const defaultYear = now.getUTCFullYear() - 1;
  const asked = /^\d{4}$/.test(String(requestedYear || "")) ? Number(requestedYear) : null;
  const year = asked && asked >= 1990 && asked <= defaultYear + 1 ? asked : defaultYear;

  const [spendYears, docYears, spending, documents, standing] = await Promise.all([
    db("spending").distinct("fiscal_year as y"),
    db("document").whereNotNull("period_year").distinct("period_year as y"),
    db("spending as s")
      .leftJoin("pillar as p", "p.pillar_id", "s.pillar_id")
      .whereIn("s.fiscal_year", [year, year - 1])
      .groupBy("s.fiscal_year", "s.category", "p.pillar_name")
      .select("s.fiscal_year as year", "s.category", "p.pillar_name")
      .sum({ cents: db.raw("(s.amount_usd * 100)::bigint") }),
    db("document as d")
      .join("doc_type as t", "t.doc_type_id", "d.doc_type_id")
      .where("d.period_year", year)
      .select("d.document_id", "d.title", "d.file_path", "d.is_published", "t.type_name")
      .orderBy("d.title"),
    db("document as d")
      .join("doc_type as t", "t.doc_type_id", "d.doc_type_id")
      .whereNull("d.period_year")
      .select(db.raw("count(*) filter (where d.is_published)::int as published"), db.raw("count(*)::int as total"))
      .first(),
  ]);

  const years = [...new Set([defaultYear, year, ...spendYears.map((r) => Number(r.y)), ...docYears.map((r) => Number(r.y))])].sort((a, b) => b - a);

  // Spending rows keyed by category + area, with this year and last year side by side.
  const rows = new Map();
  for (const r of spending) {
    const area = r.pillar_name || "Administration";
    const key = `${r.category}|${area}`;
    const row = rows.get(key) || { category: r.category, area, cents: 0n, lastCents: 0n };
    if (Number(r.year) === year) row.cents += BigInt(r.cents);
    else row.lastCents += BigInt(r.cents);
    rows.set(key, row);
  }
  const spendingRows = [...rows.values()].sort((a, b) => (b.cents > a.cents ? 1 : b.cents < a.cents ? -1 : a.category.localeCompare(b.category)));
  const totalCents = spendingRows.reduce((sum, r) => sum + r.cents, 0n);
  const lastTotalCents = spendingRows.reduce((sum, r) => sum + r.lastCents, 0n);

  const checklist = ANNUAL_SECTIONS.map((section) => {
    const docs = documents.filter((d) => section.types.includes(d.type_name));
    const published = docs.filter((d) => d.is_published);
    return {
      title: section.title,
      status: published.length ? "published" : docs.length ? "saved" : "missing",
      documents: docs.map((d) => ({ title: d.title, isPublished: d.is_published, href: d.is_published ? publicDocumentUrl(d.file_path) : null })),
    };
  });

  return {
    year, years, spendingRows, totalCents, lastTotalCents,
    hasLastYear: spendingRows.some((r) => r.lastCents > 0n),
    checklist,
    missing: checklist.filter((c) => c.status !== "published").length,
    standing: { published: Number(standing?.published || 0), total: Number(standing?.total || 0) },
  };
}

module.exports = { getFinancialReport, getStaffFinancialOverview, publicDocumentUrl, ANNUAL_SECTIONS, TYPE_LABELS };
