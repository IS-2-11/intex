"use strict";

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
      .select("d.period_year as year", "d.title", "t.type_name", "d.file_path")
      .orderBy([{ column: "t.type_name" }, { column: "d.title" }, { column: "d.document_id" }]),
  ]);

  const documents = publishedDocuments.flatMap(({ file_path, ...document }) => {
    const href = publicDocumentUrl(file_path);
    return href ? [{ ...document, href }] : [];
  });
  const years = [...new Set([...spending, ...documents].map((row) => row.year))].sort((a, b) => b - a);
  const year = years.find((item) => String(item) === requestedYear) ?? years[0];
  const categories = spending.filter((row) => row.year === year);
  const totalCents = categories.reduce((total, row) => total + BigInt(row.cents), 0n);
  return { years, year, categories, totalCents, documents: documents.filter((row) => row.year === year) };
}

module.exports = { getFinancialReport, publicDocumentUrl };
