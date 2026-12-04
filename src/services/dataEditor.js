// A-04: Allow-listed generic CRUD service for SRCA reference & content tables.
// Every table and column is explicitly defined below (never dynamic table/column SQL).
"use strict";

const { audit } = require("./audit");
const { withoutDeletedBusinessPages } = require("./businessPageDeletion");
const { publicDocumentUrl } = require("./financialReports");

class ValidationError extends Error {}

// Tables whose edits are saved as drafts first and only go public through "Publish live".
const VERSIONED_TABLES = ["story", "program"];

const PROVINCE_COORDS = {
  Central: { lat: -9.05, lon: 160.2 },
  Choiseul: { lat: -6.99, lon: 156.92 },
  Guadalcanal: { lat: -9.62, lon: 160.15 },
  Honiara: { lat: -9.4333, lon: 159.95 },
  Isabel: { lat: -8.06, lon: 159.13 },
  "Makira-Ulawa": { lat: -10.58, lon: 161.95 },
  Malaita: { lat: -8.77, lon: 160.7 },
  "Rennell and Bellona": { lat: -11.67, lon: 160.3 },
  Temotu: { lat: -10.72, lon: 165.82 },
  Western: { lat: -8.1, lon: 156.84 },
};

const TABLES = {
  program: {
    label: "Programs",
    group: "common",
    description: "Programs (type: project or social business) shown on the public site and in the field app.",
    pk: "program_id",
    publishField: { name: "is_published", value: true },
    fields: [
      { name: "program_name", label: "Name", type: "text", required: true, max: 150 },
      { name: "program_type", label: "Type", type: "select", required: true, options: ["project", "business"] },
      { name: "pillar_id", label: "Pillar", type: "fk", required: true, table: "pillar", valueCol: "pillar_id", labelCol: "pillar_name" },
      { name: "description", label: "Description", type: "textarea", required: true, max: 5000 },
      { name: "province_id", label: "Province", type: "fk", required: true, table: "province", valueCol: "province_id", labelCol: "province_name" },
      { name: "location_name", label: "Location name", type: "text", required: true, max: 100 },
      { name: "latitude", label: "Latitude (optional — auto-filled from province)", type: "number", required: false, step: "any" },
      { name: "longitude", label: "Longitude (optional — auto-filled from province)", type: "number", required: false, step: "any" },
      { name: "start_date", label: "Start date", type: "date", required: false },
      { name: "program_status", label: "Status", type: "select", required: false, options: ["planned", "active", "completed"] },
      { name: "monthly_cost_target", label: "Monthly cost target (SBD, business only)", type: "number", required: false, step: "0.01" },
      { name: "is_published", label: "Published", type: "boolean", required: false },
    ],
  },
  team_member: {
    label: "Team & Named Contacts",
    group: "common",
    description: "Staff, leadership, and board bios, plus who appears on the Contact page.",
    pk: "member_id",
    fields: [
      { name: "first_name", label: "First name", type: "text", required: true, max: 80 },
      { name: "last_name", label: "Last name", type: "text", required: true, max: 80 },
      { name: "role_title", label: "Role title", type: "text", required: true, max: 100 },
      { name: "member_group", label: "Group", type: "select", required: true, options: ["board", "leadership", "staff"] },
      { name: "bio", label: "Bio", type: "textarea", required: false, max: 3000 },
      { name: "photo_path", label: "Approved portrait path (for example, /assets/portrait.webp)", type: "text", required: false, max: 255 },
      { name: "is_public_contact", label: "Show on /contact", type: "boolean", required: false },
      { name: "contact_topics", label: "Contact topics", type: "text", required: false, max: 300 },
      { name: "public_email", label: "Public email (required if public contact)", type: "text", required: false, max: 254 },
      { name: "sort_order", label: "Sort order", type: "number", required: false, step: "1" },
    ],
  },
  organization: {
    label: "Organizations",
    group: "common",
    description: "Partner organizations and donor groups linked to SRCA.",
    pk: "organization_id",
    fields: [
      { name: "org_name", label: "Organization name", type: "text", required: true, max: 150 },
      { name: "org_type_id", label: "Organization type", type: "fk", required: true, table: "org_type", valueCol: "org_type_id", labelCol: "type_name" },
      { name: "is_public_partner", label: "Public partner", type: "boolean", required: false },
    ],
  },
  story: {
    label: "Stories",
    group: "common",
    description: "Community stories shown on the pillar story pages (Education, Basic needs, Jobs). Publishing needs publish permission and an active consent for everyone in the story.",
    pk: "story_id",
    publishField: { name: "status", value: "published" },
    fields: [
      { name: "story_title", label: "Title", type: "text", required: true, max: 150 },
      { name: "body", label: "Story text", type: "textarea", required: true, max: 15000 },
      // 12-04: a story is shown under a pillar page (/stories/<pillar slug>), not a program (migration 004).
      { name: "pillar_id", label: "Shows on the stories page for (pillar)", type: "fk", required: true, table: "pillar", valueCol: "pillar_id", labelCol: "pillar_name" },
      { name: "status", label: "Status", type: "select", required: true, options: ["draft", "published", "withdrawn"] },
    ],
    // 12-04: photos picked from approved field reports (story_photo). Picking one also ticks the
    // consent records linked to that photo, so the people in it are covered when the story is published.
    photoLinks: {
      name: "photo_ids",
      label: "Photos from field reports (only approved photos with consent are listed)",
    },
    // Many-to-many link saved to story_consent. The public story pages only show a story with at
    // least one linked consent that is not withdrawn, so publishing requires one.
    consentLinks: {
      name: "consent_ids",
      label: "Consent records for people in this story (publishing needs at least one active consent)",
    },
  },
  document: {
    label: "Accountability Documents",
    group: "common",
    description: "Publish only a reviewed public copy. Remove private contributor details when they are exempt from disclosure. Annual filings and financial reports need a reporting year. Leave the year blank for standing records such as registration, exemption materials, and policies.",
    pk: "document_id",
    publishField: { name: "is_published", value: true },
    fields: [
      { name: "title", label: "Title", type: "text", required: true, max: 150 },
      { name: "doc_type_id", label: "Document type", type: "fk", required: true, table: "doc_type", valueCol: "doc_type_id", labelCol: "type_name" },
      { name: "period_year", label: "Reporting year (leave blank for standing records)", type: "number", required: false, step: "1" },
      { name: "file_path", label: "File: upload a PDF, or paste a public HTTPS link", type: "text", required: true, max: 255, upload: "pdf" },
      { name: "is_published", label: "Published", type: "boolean", required: false },
    ],
  },
  spending: {
    label: "Annual Spending",
    group: "common",
    description: "Saved spending figures appear immediately on the public financial reports page.",
    pk: "spending_id",
    fields: [
      { name: "fiscal_year", label: "Fiscal year", type: "number", required: true, step: "1" },
      { name: "category", label: "Category", type: "text", required: true, max: 100 },
      { name: "pillar_id", label: "Pillar (blank = admin)", type: "fk", required: false, table: "pillar", valueCol: "pillar_id", labelCol: "pillar_name" },
      { name: "amount_usd", label: "Amount (USD)", type: "number", required: true, step: "0.01" },
    ],
  },
  // Listings for the public University Project Board (/project-board, src/services/projectBoard.js).
  // An open listing shows until its apply-by date passes (Solomon Islands time); set Status to
  // "closed" to take it down early. posted_at is filled in by the database when the row is created.
  open_problem: {
    label: "University Project Board",
    group: "common",
    description: "Open problems that university students and teams can apply to work on. Open listings appear on the public project board until their apply-by date passes.",
    pk: "problem_id",
    fields: [
      { name: "title", label: "Title", type: "text", required: true, max: 150 },
      { name: "pillar_id", label: "Pillar (optional)", type: "fk", required: false, table: "pillar", valueCol: "pillar_id", labelCol: "pillar_name" },
      { name: "description", label: "Description", type: "textarea", required: true, max: 5000 },
      { name: "status", label: "Status", type: "select", required: true, options: ["open", "closed"] },
      { name: "apply_by", label: "Apply by (optional)", type: "date", required: false },
      { name: "funding_amount", label: "Funding (USD, optional)", type: "number", required: false, step: "0.01" },
    ],
  },
  pillar: {
    label: "Pillars",
    group: "lookup",
    description: "Core mission pillars and their public summaries and goals.",
    pk: "pillar_id",
    fields: [
      { name: "pillar_name", label: "Name", type: "text", required: true, max: 60 },
      { name: "slug", label: "Slug", type: "text", required: true, max: 60 },
      { name: "summary", label: "Summary", type: "textarea", required: true, max: 1000 },
      { name: "goals", label: "Goals", type: "textarea", required: true, max: 1000 },
    ],
  },
  province: {
    label: "Provinces",
    group: "lookup",
    description: "Solomon Islands provinces listed in program forms.",
    pk: "province_id",
    fields: [{ name: "province_name", label: "Province name", type: "text", required: true, max: 60 }],
  },
  country: {
    label: "Countries",
    group: "lookup",
    description: "Countries available on inquiry and donor forms.",
    pk: "country_id",
    fields: [
      { name: "country_name", label: "Country name", type: "text", required: true, max: 80 },
      { name: "iso_code", label: "ISO-2 code", type: "text", required: true, max: 2 },
    ],
  },
  org_type: {
    label: "Organization Types",
    group: "lookup",
    description: "Categories for partner and donor organizations.",
    pk: "org_type_id",
    fields: [{ name: "type_name", label: "Type name", type: "text", required: true, max: 40 }],
  },
  inquiry_type: {
    label: "Inquiry Types",
    group: "lookup",
    description: "Categories on the public inquiry form.",
    pk: "inquiry_type_id",
    fields: [{ name: "type_name", label: "Type name", type: "text", required: true, max: 40 }],
  },
  support_type: {
    label: "Support Types",
    group: "lookup",
    description: "Ways visitors can choose to support SRCA.",
    pk: "support_type_id",
    fields: [{ name: "support_name", label: "Support name", type: "text", required: true, max: 40 }],
  },
  giving_range: {
    label: "Giving Ranges",
    group: "lookup",
    description: "Donation amount brackets on the inquiry form.",
    pk: "giving_range_id",
    fields: [
      { name: "range_label", label: "Label", type: "text", required: true, max: 40 },
      { name: "min_usd", label: "Min USD", type: "number", required: true, step: "0.01" },
      { name: "max_usd", label: "Max USD (blank = no upper limit)", type: "number", required: false, step: "0.01" },
    ],
  },
  crm_status: {
    label: "CRM Statuses",
    group: "lookup",
    description: "Status steps used when tracking inquiries.",
    pk: "status_id",
    fields: [
      { name: "status_name", label: "Status name", type: "text", required: true, max: 40 },
      { name: "sort_order", label: "Sort order", type: "number", required: true, step: "1" },
    ],
  },
  contact_type: {
    label: "Contact Types",
    group: "lookup",
    description: "Labels for how staff follow up on an inquiry.",
    pk: "contact_type_id",
    fields: [{ name: "type_name", label: "Type name", type: "text", required: true, max: 40 }],
  },
  entry_type: {
    label: "Field Entry Types",
    group: "lookup",
    description: "Types of reports staff can submit in the field app.",
    pk: "entry_type_id",
    fields: [{ name: "type_name", label: "Type name", type: "text", required: true, max: 40 }],
  },
  review_status: {
    label: "Review Statuses",
    group: "lookup",
    description: "Approval statuses used in the report review queue.",
    pk: "review_status_id",
    fields: [{ name: "status_name", label: "Status name", type: "text", required: true, max: 40 }],
  },
  metric_type: {
    label: "Metric Types",
    group: "lookup",
    description: "Measurements tracked in field reports and impact summaries.",
    pk: "metric_type_id",
    fields: [
      { name: "metric_name", label: "Metric name", type: "text", required: true, max: 40 },
      { name: "unit", label: "Unit", type: "text", required: true, max: 30 },
    ],
  },
  doc_type: {
    label: "Document Types",
    group: "lookup",
    description: "Categories for accountability documents.",
    pk: "doc_type_id",
    fields: [
      { name: "type_name", label: "Type name", type: "text", required: true, max: 40 },
      { name: "requires_reporting_year", label: "Requires a reporting year", type: "boolean", required: false },
    ],
  },
  email_type: {
    label: "Email Types",
    group: "lookup",
    description: "Email categories recorded in notification logs.",
    pk: "email_type_id",
    fields: [{ name: "type_name", label: "Type name", type: "text", required: true, max: 40 }],
  },
};

function listTables() {
  return Object.entries(TABLES).map(([name, def]) => ({
    name,
    label: def.label,
    group: def.group,
    description: def.description,
    fieldCount: def.fields.length,
  }));
}

function getTableDef(tableName) {
  return Object.prototype.hasOwnProperty.call(TABLES, tableName) ? TABLES[tableName] : null;
}

function coerceBody(def, body) {
  const data = {};
  for (const f of def.fields) {
    const raw = body[f.name];
    if (f.type === "boolean") {
      data[f.name] = raw === "1" || raw === "on" || raw === "true" || raw === true;
      continue;
    }
    const str = raw === undefined || raw === null ? "" : String(raw).trim();
    if (!str) {
      if (f.required) throw new ValidationError(`${f.label} is required.`);
      data[f.name] = null;
      continue;
    }
    if (f.type === "number" || f.type === "fk") {
      const n = Number(str);
      if (!Number.isFinite(n)) throw new ValidationError(`${f.label} must be a number.`);
      if (f.name === "period_year" && (!Number.isInteger(n) || n < 1000 || n > 9999)) {
        throw new ValidationError("Enter the reporting year as a four-digit year.");
      }
      data[f.name] = f.type === "fk" || f.step === "1" ? Math.trunc(n) : n;
    } else if (f.type === "select") {
      if (!f.options.includes(str)) throw new ValidationError(`${f.label} must be one of: ${f.options.join(", ")}.`);
      data[f.name] = str;
    } else if (f.type === "date") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) throw new ValidationError(`${f.label} must be YYYY-MM-DD.`);
      data[f.name] = str;
    } else {
      if (f.max && str.length > f.max) throw new ValidationError(`${f.label} must be ${f.max} characters or fewer.`);
      data[f.name] = f.name === "iso_code" ? str.toUpperCase() : str;
    }
  }
  return data;
}

function requiresPublishPermission(def, data) {
  if (!def.publishField) return false;
  return data[def.publishField.name] === def.publishField.value;
}

function applyLifecycleColumns(tableName, data, actorId) {
  const now = new Date();
  if (tableName === "story") {
    if (data.status === "published") {
      data.published_by_user_id = actorId;
      data.published_at = now;
      data.withdrawn_at = null;
    } else if (data.status === "withdrawn") {
      data.withdrawn_at = now;
    } else {
      data.published_by_user_id = null;
      data.published_at = null;
      data.withdrawn_at = null;
    }
  } else if (tableName === "document") {
    data.published_at = data.is_published ? now : null;
  }
}

async function fillProgramCoords(db, data) {
  if (data.latitude !== null && data.longitude !== null) return;
  const prov = await db("province").where({ province_id: data.province_id }).first("province_name");
  const fallback = PROVINCE_COORDS[prov?.province_name] || PROVINCE_COORDS.Honiara;
  if (data.latitude === null) data.latitude = fallback.lat;
  if (data.longitude === null) data.longitude = fallback.lon;
}

function validateTableRules(tableName, data) {
  if (tableName === "program") {
    if (data.latitude < -13 || data.latitude > -5) {
      throw new ValidationError("Latitude must be between -13 and -5 (Solomon Islands is south of the equator, e.g. -9.43), or leave it blank to auto-fill from the province.");
    }
    if (data.longitude < 155 || data.longitude > 171) {
      throw new ValidationError("Longitude must be between 155 and 171 (Solomon Islands), or leave it blank to auto-fill from the province.");
    }
    if (data.program_type !== "business" && data.monthly_cost_target !== null) {
      throw new ValidationError("Monthly cost target is only allowed for businesses — leave it blank when Type is 'project'.");
    }
    if (data.monthly_cost_target !== null && data.monthly_cost_target < 0) {
      throw new ValidationError("Monthly cost target must be 0 or more.");
    }
  } else if (tableName === "team_member") {
    if (data.is_public_contact && !data.public_email) {
      throw new ValidationError("Public email is required when 'Show on /contact' is checked.");
    }
  } else if (tableName === "giving_range") {
    if (data.min_usd < 0) throw new ValidationError("Min USD must be 0 or more.");
    if (data.max_usd !== null && data.max_usd < data.min_usd) throw new ValidationError("Max USD must be greater than or equal to Min USD.");
  } else if (tableName === "spending") {
    if (data.amount_usd < 0) throw new ValidationError("Amount (USD) must be 0 or more.");
  } else if (tableName === "open_problem") {
    if (data.funding_amount !== null && data.funding_amount < 0) throw new ValidationError("Funding (USD) must be 0 or more, or leave it blank.");
  } else if (tableName === "document" && data.is_published && !publicDocumentUrl(data.file_path)) {
    throw new ValidationError("Upload a PDF, or use a public HTTPS link, to publish this document.");
  }
}

function parseConsentIds(body) {
  const raw = body.consent_ids;
  const list = raw === undefined || raw === null || raw === "" ? [] : Array.isArray(raw) ? raw : [raw];
  const ids = [];
  for (const v of list) {
    if (!/^\d{1,9}$/.test(String(v))) throw new ValidationError("Choose consent records from the list.");
    ids.push(Number(v));
  }
  return [...new Set(ids)];
}

// Checks the chosen consents exist, and that a published story has at least one that is active.
async function validateConsentLinks(db, data, consentIds) {
  const found = consentIds.length
    ? await db("consent").whereIn("consent_id", consentIds).select("consent_id", "withdrawn_at")
    : [];
  if (found.length !== consentIds.length) throw new ValidationError("One of the chosen consent records was not found.");
  if (data.status !== "published") return;
  // Mirrors the public story pages: any withdrawn consent hides the story, so it can't be published.
  if (found.some((c) => c.withdrawn_at)) {
    throw new ValidationError("A published story can't be linked to a withdrawn consent. Untick it, or save the story as a draft.");
  }
  if (!found.length) {
    throw new ValidationError("A published story needs at least one consent record that has not been withdrawn. Record consent under Consent first, then link it here.");
  }
}

function parsePhotoIds(body) {
  const raw = body.photo_ids;
  const list = raw === undefined || raw === null || raw === "" ? [] : Array.isArray(raw) ? raw : [raw];
  const ids = [];
  for (const v of list) {
    if (!/^\d{1,9}$/.test(String(v))) throw new ValidationError("Choose photos from the list.");
    ids.push(Number(v));
  }
  return [...new Set(ids)].slice(0, 12);
}

// Field-report photos a story may use: uploaded, from an approved report, not withdrawn, and with the
// consent the photo_publishable view requires (the same rule as the impact map and the public story pages).
function publishablePhotos(db) {
  return db("photo as ph")
    .join("photo_publishable as pp", "pp.photo_id", "ph.photo_id")
    .join("field_entry as fe", "fe.entry_id", "ph.entry_id")
    .join("program as pr", "pr.program_id", "fe.program_id")
    .where("pp.is_publishable", true);
}

// Checks the chosen photos can be shown publicly and returns the consent records linked to them.
async function validatePhotoLinks(db, photoIds) {
  if (!photoIds.length) return [];
  const ok = await publishablePhotos(db).whereIn("ph.photo_id", photoIds).pluck("ph.photo_id");
  if (ok.length !== photoIds.length) throw new ValidationError("One of the chosen photos can no longer be shown publicly (its report or consent changed). Untick it and save again.");
  return db("photo_consent").whereIn("photo_id", photoIds).distinct().pluck("consent_id");
}

async function savePhotoLinks(trx, storyId, photoIds) {
  await trx("story_photo").where({ story_id: storyId }).del();
  if (photoIds.length) await trx("story_photo").insert(photoIds.map((photoId) => ({ story_id: storyId, photo_id: photoId })));
}

async function saveConsentLinks(trx, storyId, consentIds) {
  await trx("story_consent").where({ story_id: storyId }).del();
  if (consentIds.length) {
    await trx("story_consent").insert(consentIds.map((consentId) => ({ story_id: storyId, consent_id: consentId })));
  }
}

function friendlyPgError(err) {
  if (err?.code === "23505") return "A record with that unique value already exists.";
  if (err?.code === "23503") return "Cannot save or delete because another record depends on this value (or a selected reference was not found).";
  if (err?.code === "23514") return `One of the fields failed a database check (${err.constraint || "check constraint"}). Please double-check your numbers and required fields.`;
  return null;
}

async function validateDocumentYear(trx, data) {
  if (data.period_year !== null) return;
  const type = await trx("doc_type").where({ doc_type_id: data.doc_type_id }).first("requires_reporting_year");
  if (type?.requires_reporting_year) throw new ValidationError("Enter a reporting year for this document type.");
}

function createDataEditor({ db }) {
  async function loadTableView(tableName, query = {}, { businessOnly = false } = {}) {
    const def = getTableDef(tableName);
    if (!def) return null;
    const filters = parseListFilters(def, query);
    const fkLookups = {};
    await Promise.all(
      def.fields
        .filter((f) => f.type === "fk")
        .map(async (f) => {
          fkLookups[f.name] = await db(f.table).orderBy(f.labelCol).select(f.valueCol, f.labelCol);
        })
    );
    // Filters run in the database first, then the 100-row cap, so a search finds older records too.
    const table = businessOnly ? withoutDeletedBusinessPages(db, db(tableName)) : db(tableName);
    const rows = await applyListFilters(db, table, def, filters).orderBy(def.pk, "desc").limit(100);
    let consentOptions = [];
    const consentLinks = {};
    if (def.consentLinks) {
      consentOptions = await db("consent")
        .orderBy("person_last").orderBy("person_first").orderBy("consent_id")
        .select("consent_id", "person_first", "person_last", "consent_method", "consented_at", "withdrawn_at");
      const links = rows.length
        ? await db("story_consent").whereIn("story_id", rows.map((r) => r[def.pk])).select("story_id", "consent_id")
        : [];
      for (const l of links) (consentLinks[l.story_id] ||= []).push(l.consent_id);
    }
    let photoOptions = [];
    if (def.photoLinks) {
      photoOptions = await publishablePhotos(db)
        .orderBy("ph.taken_at", "desc").limit(60)
        .select("ph.photo_id", "ph.alt_text", "ph.caption", "ph.taken_at", "fe.entry_id", "fe.entry_date", "pr.program_name", "pr.pillar_id");
      const pc = photoOptions.length
        ? await db("photo_consent").whereIn("photo_id", photoOptions.map((o) => o.photo_id)).select("photo_id", "consent_id")
        : [];
      for (const o of photoOptions) o.consent_ids = pc.filter((x) => x.photo_id === o.photo_id).map((x) => x.consent_id);
    }
    return { tableName, def, fkLookups, rows, consentOptions, consentLinks, photoOptions, filters, filterFields: filterableFields(def) };
  }

  async function createRow(actorId, tableName, body, { canPublish }) {
    // Stories and programs go through recordVersions.js (draft -> publish), never straight to the live row.
    if (VERSIONED_TABLES.includes(tableName)) throw new Error(`${tableName} must be saved through the draft/publish flow.`);
    const def = getTableDef(tableName);
    if (!def) return { ok: false, notFound: true };
    const data = coerceBody(def, body);
    const consentIds = def.consentLinks ? parseConsentIds(body) : null;
    if (tableName === "program") await fillProgramCoords(db, data);
    validateTableRules(tableName, data);
    if (requiresPublishPermission(def, data) && !canPublish) {
      return { ok: false, forbidden: true, error: "Only roles with publish permission can publish records." };
    }
    if (consentIds) await validateConsentLinks(db, data, consentIds);
    applyLifecycleColumns(tableName, data, actorId);
    try {
      return await db.transaction(async (trx) => {
        if (tableName === "document") await validateDocumentYear(trx, data);
        const [inserted] = await trx(tableName).insert(data).returning(def.pk);
        const id = inserted[def.pk];
        if (consentIds) await saveConsentLinks(trx, id, consentIds);
        await audit(trx, {
          userId: actorId,
          action: requiresPublishPermission(def, data) ? "publish" : "create",
          tableName,
          recordId: id,
          details: { event: "data_editor_create" },
        });
        return { ok: true, id };
      });
    } catch (err) {
      const msg = friendlyPgError(err);
      if (msg) throw new ValidationError(msg);
      throw err;
    }
  }

  async function updateRow(actorId, tableName, id, body, { canPublish }) {
    // Stories and programs go through recordVersions.js (draft -> publish), never straight to the live row.
    if (VERSIONED_TABLES.includes(tableName)) throw new Error(`${tableName} must be saved through the draft/publish flow.`);
    const def = getTableDef(tableName);
    if (!def) return { ok: false, notFound: true };
    const data = coerceBody(def, body);
    const consentIds = def.consentLinks ? parseConsentIds(body) : null;
    if (tableName === "program") await fillProgramCoords(db, data);
    validateTableRules(tableName, data);
    if (requiresPublishPermission(def, data) && !canPublish) {
      return { ok: false, forbidden: true, error: "Only roles with publish permission can publish records." };
    }
    if (consentIds) await validateConsentLinks(db, data, consentIds);
    applyLifecycleColumns(tableName, data, actorId);
    try {
      return await db.transaction(async (trx) => {
        const existing = await trx(tableName).where({ [def.pk]: id }).first();
        if (!existing) return { ok: false, notFound: true };
        if (tableName === "document") await validateDocumentYear(trx, data);
        await trx(tableName).where({ [def.pk]: id }).update(data);
        if (consentIds) await saveConsentLinks(trx, id, consentIds);
        await audit(trx, {
          userId: actorId,
          action: requiresPublishPermission(def, data) ? "publish" : "update",
          tableName,
          recordId: id,
          details: { event: "data_editor_update" },
        });
        return { ok: true, id };
      });
    } catch (err) {
      const msg = friendlyPgError(err);
      if (msg) throw new ValidationError(msg);
      throw err;
    }
  }

  async function deleteRow(actorId, tableName, id) {
    const def = getTableDef(tableName);
    if (!def) return { ok: false, notFound: true };
    try {
      return await db.transaction(async (trx) => {
        if (tableName === "program") {
          const program = await trx("program").where({ program_id: id }).forUpdate().first("program_type");
          if (program?.program_type === "business") {
            throw new ValidationError("Request business page deletion in Site editor → Business pages.");
          }
        }
        // Stories/programs keep their draft history in content_version; remove it with the record.
        if (VERSIONED_TABLES.includes(tableName)) await trx("content_version").where({ [def.pk]: id }).del();
        const count = await trx(tableName).where({ [def.pk]: id }).del();
        if (!count) return { ok: false, notFound: true };
        await audit(trx, {
          userId: actorId,
          action: "delete",
          tableName,
          recordId: id,
          details: { event: "data_editor_delete" },
        });
        return { ok: true };
      });
    } catch (err) {
      const msg = friendlyPgError(err);
      if (msg) throw new ValidationError(msg);
      throw err;
    }
  }

  return { listTables, getTableDef, loadTableView, createRow, updateRow, deleteRow, ValidationError };
}

// ---------- list search and filters (GET /admin/data/:table?q=...&f_program_type=...) ----------
// q matches every text field of the table (ILIKE, case-insensitive) and the label of every lookup
// (fk) field, so "Honiara" or "Guadalcanal" finds a program by location or province; on Stories it
// also matches the names of people linked through consent records. Each select,
// lookup and yes/no field can also be filtered exactly; the query key is "f_" + the field name (so it
// never looks like a field of the add/edit form on the same page). Every value
// is checked against the field's allowed values and passed to Knex as a bound parameter.
const filterableFields = (def) => def.fields.filter((f) => ["select", "fk", "boolean"].includes(f.type));

function parseListFilters(def, query = {}) {
  const out = { q: "", fields: {} };
  const q = typeof query.q === "string" ? query.q.trim().slice(0, 100) : "";
  out.q = q;
  for (const f of filterableFields(def)) {
    const raw = query[`f_${f.name}`];
    if (typeof raw !== "string" || raw === "") continue;
    if (f.type === "select" && f.options.includes(raw)) out.fields[f.name] = raw;
    else if (f.type === "fk" && /^\d{1,9}$/.test(raw)) out.fields[f.name] = Number(raw);
    else if (f.type === "boolean" && (raw === "yes" || raw === "no")) out.fields[f.name] = raw;
  }
  return out;
}

function applyListFilters(db, builder, def, filters) {
  for (const [name, value] of Object.entries(filters.fields)) {
    const f = def.fields.find((x) => x.name === name);
    if (f.type === "boolean") {
      if (value === "yes") builder.where(name, true);
      else builder.where((w) => w.where(name, false).orWhereNull(name));
    } else builder.where(name, value);
  }
  if (filters.q) {
    const pattern = `%${filters.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const textFields = def.fields.filter((f) => f.type === "text" || f.type === "textarea");
    const fkFields = def.fields.filter((f) => f.type === "fk");
    builder.where((w) => {
      for (const f of textFields) w.orWhereILike(f.name, pattern);
      for (const f of fkFields) w.orWhereIn(f.name, db(f.table).select(f.valueCol).whereILike(f.labelCol, pattern));
      // Stories: also find a story by the name of a person linked to it through a consent record.
      if (def.consentLinks) {
        w.orWhereIn(def.pk, db("story_consent as sc").join("consent as c", "c.consent_id", "sc.consent_id")
          .where((n) => n.whereILike("c.person_first", pattern).orWhereILike("c.person_last", pattern)
            .orWhereRaw("(c.person_first || ' ' || c.person_last) ILIKE ?", [pattern]))
          .select("sc.story_id"));
      }
    });
  }
  return builder;
}

const hasActiveFilters = (filters) => Boolean(filters && (filters.q || Object.keys(filters.fields).length));

// The helpers below are shared with recordVersions.js (drafts + publish for stories and programs).
module.exports = {
  createDataEditor, TABLES, ValidationError, VERSIONED_TABLES, parseListFilters, hasActiveFilters,
  coerceBody, fillProgramCoords, validateTableRules, parseConsentIds, validateConsentLinks, saveConsentLinks, friendlyPgError,
  parsePhotoIds, validatePhotoLinks, savePhotoLinks,
};
