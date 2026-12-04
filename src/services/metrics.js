// P-05 (staff metrics/reports) and W-02 (public home impact numbers).
// Public numbers ONLY ever read field_entry rows whose review_status is 'Approved'.
"use strict";

const { isOverdueInquiry } = require("./businessDays");

// Numbers for the public home page. Runs four queries in parallel: overall approved count + as-of
// date, totals per metric (e.g. people_served), totals per pillar, and active programs.
async function getPublicMetrics(db) {
  const [summary, metricRows, pillarRows, programRow] = await Promise.all([
    db("field_entry as fe")
      .join("review_status as rs", "rs.review_status_id", "fe.review_status_id")
      .whereRaw("lower(rs.status_name) = 'approved'")
      .select(
        db.raw("COUNT(fe.entry_id)::int AS approved_entries"),
        db.raw("MAX(COALESCE(fe.reviewed_at, fe.synced_at)) AS as_of")
      )
      .first(),
    db("entry_metric as em")
      .join("field_entry as fe", "fe.entry_id", "em.entry_id")
      .join("review_status as rs", "rs.review_status_id", "fe.review_status_id")
      .join("metric_type as mt", "mt.metric_type_id", "em.metric_type_id")
      .whereRaw("lower(rs.status_name) = 'approved'")
      .groupBy("mt.metric_name")
      .select("mt.metric_name", db.raw("COALESCE(SUM(em.metric_value), 0)::numeric AS total")),
    db("pillar as p")
      .leftJoin("program as pr", "pr.pillar_id", "p.pillar_id")
      .leftJoin("field_entry as fe", "fe.program_id", "pr.program_id")
      .leftJoin("review_status as rs", "rs.review_status_id", "fe.review_status_id")
      .leftJoin("entry_metric as em", "em.entry_id", "fe.entry_id")
      .leftJoin("metric_type as mt", "mt.metric_type_id", "em.metric_type_id")
      .groupBy("p.pillar_id", "p.pillar_name", "p.slug", "p.summary")
      .orderBy("p.pillar_id")
      .select(
        "p.pillar_id",
        "p.pillar_name",
        "p.slug",
        "p.summary",
        db.raw("COUNT(DISTINCT CASE WHEN lower(rs.status_name) = 'approved' THEN fe.entry_id END)::int AS approved_entries"),
        db.raw("COALESCE(SUM(CASE WHEN lower(rs.status_name) = 'approved' AND mt.metric_name = 'people_served' THEN em.metric_value ELSE 0 END), 0)::numeric AS people_served")
      ),
    db("program")
      .where((q) => q.whereNull("program_status").orWhere("program_status", "active"))
      .count({ n: "*" })
      .first(),
  ]);

  const totals = Object.fromEntries(metricRows.map((r) => [r.metric_name, Number(r.total)]));
  return {
    approvedEntries: Number(summary?.approved_entries || 0),
    peopleServed: Number(totals.people_served || 0),
    employees: Number(totals.employees || 0),
    activePrograms: Number(programRow?.n || 0),
    asOfDate: summary?.as_of ? new Date(summary.as_of) : null,
    byPillar: pillarRows.map((p) => ({
      pillarId: p.pillar_id,
      name: p.pillar_name,
      slug: p.slug,
      summary: p.summary,
      approvedEntries: Number(p.approved_entries || 0),
      peopleServed: Number(p.people_served || 0),
    })),
  };
}

// Staff dashboard numbers: everything public, plus counts by review status, inquiry reply counts,
// overdue inquiries and a 6-month trend of approved reports.
async function getStaffDashboard(db, now = new Date()) {
  const [publicMetrics, statusCounts, inquiryCounts, unanswered, monthlyRows] = await Promise.all([
    getPublicMetrics(db),
    db("field_entry as fe")
      .join("review_status as rs", "rs.review_status_id", "fe.review_status_id")
      .groupBy("rs.status_name")
      .select("rs.status_name", db.raw("COUNT(*)::int AS n")),
    db("inquiry").where({ is_spam: false }).count({ total: "*", replied: "first_response_at" }).first(),
    db("inquiry").where({ is_spam: false }).whereNull("first_response_at").select("inquiry_id", "submitted_at", "first_response_at", "is_spam"),
    db("field_entry as fe")
      .join("review_status as rs", "rs.review_status_id", "fe.review_status_id")
      .leftJoin("entry_metric as em", "em.entry_id", "fe.entry_id")
      .leftJoin("metric_type as mt", "mt.metric_type_id", "em.metric_type_id")
      .whereRaw("lower(rs.status_name) = 'approved'")
      .where("fe.entry_date", ">=", db.raw("CURRENT_DATE - INTERVAL '6 months'"))
      .groupByRaw("to_char(fe.entry_date, 'YYYY-MM')")
      .orderByRaw("to_char(fe.entry_date, 'YYYY-MM') ASC")
      .select(
        db.raw("to_char(fe.entry_date, 'YYYY-MM') AS month"),
        db.raw("COUNT(DISTINCT fe.entry_id)::int AS approved_entries"),
        db.raw("COALESCE(SUM(CASE WHEN mt.metric_name = 'people_served' THEN em.metric_value ELSE 0 END), 0)::numeric AS people_served")
      ),
  ]);

  const byStatus = Object.fromEntries(statusCounts.map((r) => [r.status_name.toLowerCase(), Number(r.n)]));
  const inquiryTotal = Number(inquiryCounts?.total || 0);
  const awaitingReply = inquiryTotal - Number(inquiryCounts?.replied || 0);
  const overdueInquiries = unanswered.filter((r) => isOverdueInquiry(r, now)).length;

  return {
    ...publicMetrics,
    pendingEntries: byStatus.pending || 0,
    needsUpdateEntries: byStatus["needs update"] || 0,
    inquiryTotal,
    awaitingReply,
    overdueInquiries,
    monthlyTrend: monthlyRows.map((m) => ({
      month: m.month,
      approvedEntries: Number(m.approved_entries || 0),
      peopleServed: Number(m.people_served || 0),
    })),
  };
}

// Drill-down pages behind the "People served" and "Employees reported" cards
// (GET /admin/reports/:metric). Same rule as the cards: APPROVED field reports only, so the
// totals here always add up to the number on the card.
const DRILLDOWN_METRICS = {
  "people-served": {
    metricName: "people_served",
    label: "People served",
    explanation: "The number of people reached, added up from every approved field report that recorded a \"people served\" figure. Pending reports and reports sent back for changes are not counted until they are approved.",
  },
  employees: {
    metricName: "employees",
    label: "Employees reported",
    explanation: "The number of employees reported by SR&C's social businesses, added up from approved \"Business metrics\" field reports.",
  },
};

async function getMetricBreakdown(db, slug, { recentLimit = 25 } = {}) {
  const def = DRILLDOWN_METRICS[slug];
  if (!def) return null;
  const approved = () => db("entry_metric as em")
    .join("metric_type as mt", "mt.metric_type_id", "em.metric_type_id")
    .join("field_entry as fe", "fe.entry_id", "em.entry_id")
    .join("review_status as rs", "rs.review_status_id", "fe.review_status_id")
    .join("program as p", "p.program_id", "fe.program_id")
    .join("pillar as pl", "pl.pillar_id", "p.pillar_id")
    .whereRaw("lower(rs.status_name) = 'approved'")
    .where("mt.metric_name", def.metricName);

  const [byProgram, recent] = await Promise.all([
    approved()
      .groupBy("p.program_id", "p.program_name", "pl.pillar_id", "pl.pillar_name")
      .orderByRaw("SUM(em.metric_value) DESC, p.program_name ASC")
      .select(
        "p.program_id",
        "p.program_name",
        "pl.pillar_id",
        "pl.pillar_name",
        db.raw("COUNT(DISTINCT fe.entry_id)::int AS reports"),
        db.raw("COALESCE(SUM(em.metric_value), 0)::numeric AS total")
      ),
    approved()
      .orderBy([{ column: "fe.entry_date", order: "desc" }, { column: "fe.entry_id", order: "desc" }])
      .limit(recentLimit)
      .select(
        "fe.entry_id",
        db.raw("to_char(fe.entry_date, 'YYYY-MM-DD') AS entry_date"),
        "p.program_name",
        "pl.pillar_name",
        db.raw("em.metric_value::numeric AS value")
      ),
  ]);

  const programs = byProgram.map((r) => ({
    programId: r.program_id,
    programName: r.program_name,
    pillarId: r.pillar_id,
    pillarName: r.pillar_name,
    reports: Number(r.reports || 0),
    total: Number(r.total || 0),
  }));
  return {
    slug,
    label: def.label,
    explanation: def.explanation,
    total: programs.reduce((sum, p) => sum + p.total, 0),
    programs,
    recent: recent.map((r) => ({ entryId: r.entry_id, entryDate: r.entry_date, programName: r.program_name, pillarName: r.pillar_name, value: Number(r.value || 0) })),
  };
}

module.exports = { getPublicMetrics, getStaffDashboard, getMetricBreakdown, DRILLDOWN_METRICS };
