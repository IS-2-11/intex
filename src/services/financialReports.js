// Yearly financial reports: data for the public /financial-reports page (also served at /accountability).
// Reads only aggregate `spending` rows (summed per year, category and pillar, in whole cents as BigInt so
// totals never pick up floating-point rounding) and PUBLISHED `document` rows. Documents are grouped
// into annual sections (reports, statements, filings for the selected year) and standing disclosures
// (registration, policies...: period_year is NULL, so they show for every year).
// publicDocumentUrl() is also used by the Records & lists editor: a document link must be a public
// https:// URL (no username/password) or a PDF under /docs/ or /assets/, so a javascript: or other
// unsafe link can never be published.
"use strict";

const ANNUAL_SECTIONS = [
  { title: "Annual reports", types: ["Annual report"] },
  { title: "Financial statements", types: ["Financial", "Audited financial statements", "Reviewed financial statements"], description: "Audited or reviewed statements, when available." },
  { title: "Regulatory and tax filings", types: ["Annual regulatory filing", "Form 990", "Form 990-EZ", "Form 990-PF", "Form 990-N", "Form 990-T"], description: "Public filings and amendments, including Form 990 returns where applicable." },
];

const DISCLOSURE_SECTIONS = [
  { title: "Registration and tax status", types: ["Registration and tax status", "Tax exemption application", "Tax exemption letter and correspondence"],
    description: "Registration records and, where applicable, exemption applications, determination letters, and supporting correspondence.", statusLink: true },
  { title: "Board and affiliations", types: ["Board roster and affiliations"], description: "Board members and their organizational affiliations." },
  { title: "Governance policies", types: ["Bylaws", "Governance", "Conflict of interest policy", "Executive compensation policy", "Financial policy and internal controls", "Expense reimbursement policy", "Whistleblower policy"],
    description: "Bylaws, conflict of interest, executive compensation, financial controls, reimbursement, and reporting concerns." },
  { title: "Donor reporting", types: ["Use of funds and donor reporting", "Candid profile"], description: "Use-of-funds reports and published nonprofit profiles." },
];

function groupDocuments(sections, documents) {
  const grouped = sections.map((section) => ({
    ...section,
    documents: documents.filter((document) => section.types.includes(document.type_name)),
  }));
  const other = documents.filter((document) => !sections.some((section) => section.types.includes(document.type_name)));
  if (other.length) grouped.push({ title: "Other public records", documents: other });
  return grouped;
}

// CRM documents reference either a public PDF in the site's static folders or a public HTTPS URL.
function publicDocumentUrl(path) {
  const value = path.trim();
  if (/^\/?(?:docs|assets)\/(?:[a-z\d_-]+\/)*[a-z\d_-][a-z\d_.-]*\.pdf$/i.test(value)) {
    return `/${value.replace(/^\//, "")}`;
  }
  if (value.startsWith("https://")) {
    const url = URL.parse(value);
    if (url && !url.username && !url.password) return url.href;
  }
  return null;
}

async function getFinancialReport(db, requestedYear) {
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
  const year = years.find((item) => String(item) === requestedYear) ?? years[0];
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
    years, year, categories, areas, annualSpending, maxAnnualCents,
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

module.exports = { getFinancialReport, getStaffFinancialOverview, publicDocumentUrl, ANNUAL_SECTIONS };
