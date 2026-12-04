// C-01..C-04 (staff side): inquiry filtering, owner assignment, notes, additional contacts,
// 5-business-day overdue detection, and CSV export data.
"use strict";

const { audit } = require("./audit");
const { isOverdueInquiry } = require("./businessDays");

const PAGE_SIZE = 25;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Factory that returns the CRM functions bound to one database connection. `now` can be faked in tests.
function createCrm({ db, now = () => Date.now() }) {
  const listStatuses = () => db("crm_status").select("status_id", "status_name").orderBy("sort_order");
  const listTypes = () => db("inquiry_type").select("inquiry_type_id", "type_name").orderBy("inquiry_type_id");
  const listPillars = () => db("pillar").select("pillar_id", "pillar_name").orderBy("pillar_id");
  const listStaff = () =>
    db("staff_user as u")
      .join("role as r", "r.role_id", "u.role_id")
      .where("u.is_active", true)
      .whereIn("r.role_name", ["admin", "editor", "viewer"])
      .orderBy(["u.first_name", "u.last_name"])
      .select("u.user_id", "u.first_name", "u.last_name", "r.role_name");

  async function listFilters() {
    const [statuses, types, pillars, staff] = await Promise.all([listStatuses(), listTypes(), listPillars(), listStaff()]);
    return { statuses, types, pillars, staff };
  }

  // Builds the shared Knex query behind both the inquiry list and the CSV export, applying each filter
  // only when it is a valid number (or a known keyword like "spam" / "unassigned").
  function buildInquiryQuery({ status = "", type = "", pillar = "", owner = "", overdue = false, awaiting = false }) {
    const q = db("inquiry as i")
      .join("contact as c", "c.contact_id", "i.contact_id")
      .join("inquiry_type as it", "it.inquiry_type_id", "i.inquiry_type_id")
      .join("crm_status as s", "s.status_id", "c.status_id")
      .leftJoin("organization as o", "o.organization_id", "c.organization_id")
      .leftJoin("staff_user as u", "u.user_id", "c.owner_user_id");

    if (status === "spam") {
      q.where("i.is_spam", true);
    } else {
      q.where("i.is_spam", false);
      if (/^\d+$/.test(status)) q.where("c.status_id", Number(status));
    }
    if (/^\d+$/.test(type)) q.where("i.inquiry_type_id", Number(type));
    if (/^\d+$/.test(pillar)) {
      q.whereExists(function () {
        this.select(1).from("inquiry_pillar as ip").whereRaw("ip.inquiry_id = i.inquiry_id").andWhere("ip.pillar_id", Number(pillar));
      });
    }
    if (owner === "unassigned") q.whereNull("c.owner_user_id");
    else if (/^\d+$/.test(owner)) q.where("c.owner_user_id", Number(owner));

    if (overdue || awaiting) q.where("i.is_spam", false).whereNull("i.first_response_at");
    return q;
  }

  // One page (25 rows) of inquiries plus the total count for the pager.
  async function listInquiries({ status = "", type = "", pillar = "", owner = "", overdue = false, awaiting = false, page = 1 } = {}) {
    const q = buildInquiryQuery({ status, type, pillar, owner, overdue, awaiting });
    const cols = [
      "i.inquiry_id", "i.submitted_at", "i.is_spam", "i.first_response_at",
      "it.type_name", "c.first_name", "c.last_name", "o.org_name", "s.status_name",
      "c.owner_user_id", "u.first_name as owner_first_name", "u.last_name as owner_last_name",
    ];
    const currentNow = new Date(now());

    if (overdue) {
      const all = await q.select(cols).orderBy([{ column: "i.submitted_at", order: "desc" }, { column: "i.inquiry_id", order: "desc" }]);
      const filtered = all.filter((r) => isOverdueInquiry(r, currentNow)).map((r) => ({ ...r, isOverdue: true }));
      const total = filtered.length;
      const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      const p = Math.min(Math.max(1, page), pages);
      return { rows: filtered.slice((p - 1) * PAGE_SIZE, p * PAGE_SIZE), page: p, pages, total };
    }

    const [{ n }] = await q.clone().count({ n: "*" });
    const total = Number(n);
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const p = Math.min(Math.max(1, page), pages);
    const rawRows = await q
      .select(cols)
      .orderBy([{ column: "i.submitted_at", order: "desc" }, { column: "i.inquiry_id", order: "desc" }])
      .limit(PAGE_SIZE).offset((p - 1) * PAGE_SIZE);
    const rows = rawRows.map((r) => ({ ...r, isOverdue: isOverdueInquiry(r, currentNow) }));
    return { rows, page: p, pages, total };
  }

  // Every matching inquiry (no paging) for the admin CSV export.
  async function listExportRows({ status = "", type = "", pillar = "", owner = "", overdue = false, awaiting = false } = {}) {
    const q = buildInquiryQuery({ status, type, pillar, owner, overdue, awaiting });
    const rows = await q
      .leftJoin("country as co", "co.country_id", "c.country_id")
      .leftJoin("giving_range as g", "g.giving_range_id", "i.giving_range_id")
      .select(
        "i.inquiry_id", "i.submitted_at", "i.is_spam", "i.first_response_at", "i.source_page",
        "it.type_name", "c.first_name", "c.last_name", "c.email", "c.phone",
        "o.org_name", "co.country_name", "c.state_region", "s.status_name", "g.range_label",
        "u.first_name as owner_first_name", "u.last_name as owner_last_name"
      )
      .orderBy([{ column: "i.submitted_at", order: "desc" }, { column: "i.inquiry_id", order: "desc" }]);
    const currentNow = new Date(now());
    const out = rows.map((r) => ({ ...r, isOverdue: isOverdueInquiry(r, currentNow) }));
    return overdue ? out.filter((r) => r.isOverdue) : out;
  }

  // Everything the inquiry detail page needs: contact, message, pillars, notes, extra contacts, emails.
  async function getInquiry(id) {
    const inquiry = await db("inquiry as i")
      .join("contact as c", "c.contact_id", "i.contact_id")
      .join("inquiry_type as it", "it.inquiry_type_id", "i.inquiry_type_id")
      .join("crm_status as s", "s.status_id", "c.status_id")
      .leftJoin("organization as o", "o.organization_id", "c.organization_id")
      .leftJoin("country as co", "co.country_id", "c.country_id")
      .leftJoin("giving_range as g", "g.giving_range_id", "i.giving_range_id")
      .leftJoin("staff_user as u", "u.user_id", "c.owner_user_id")
      .where("i.inquiry_id", id)
      .first(
        "i.inquiry_id", "i.submitted_at", "i.message", db.raw("to_jsonb(i)->'custom_answers' as custom_answers"), "i.is_spam", "i.source_page", "i.university_program", "i.first_response_at",
        "it.type_name", "c.contact_id", "c.first_name", "c.last_name", "c.email", "c.phone", "c.job_title", "c.state_region",
        "c.newsletter_opt_in", "c.status_id", "s.status_name", "o.org_name", "co.country_name", "g.range_label",
        "c.owner_user_id", "u.first_name as owner_first_name", "u.last_name as owner_last_name"
      );
    if (!inquiry) return null;
    const [pillars, supportTypes, emails, notes, additionalContacts] = await Promise.all([
      db("inquiry_pillar as ip").join("pillar as p", "p.pillar_id", "ip.pillar_id").where("ip.inquiry_id", id).orderBy("p.pillar_id").pluck("p.pillar_name"),
      db("inquiry_support_type as s").join("support_type as t", "t.support_type_id", "s.support_type_id").where("s.inquiry_id", id).orderBy("t.support_type_id").pluck("t.support_name"),
      db("email_log as e").join("email_type as t", "t.email_type_id", "e.email_type_id").where("e.inquiry_id", id)
        .select("e.email_id", "t.type_name", "e.to_address", "e.sent_at", "e.delivery_status").orderBy("e.email_id", "desc"),
      db("contact_note as n").join("staff_user as u", "u.user_id", "n.author_user_id")
        .where("n.contact_id", inquiry.contact_id)
        .orderBy("n.note_num", "desc")
        .select("n.note_id", "n.note_num", "n.note_text", "n.created_at", "u.first_name as author_first_name", "u.last_name as author_last_name"),
      db("additional_contact")
        .where({ contact_id: inquiry.contact_id })
        .orderBy("addl_num", "asc")
        .select("additional_contact_id", "addl_num", "first_name", "last_name", "email", "phone", "role_title"),
    ]);
    return {
      ...inquiry,
      isOverdue: isOverdueInquiry(inquiry, new Date(now())),
      pillars,
      supportTypes,
      emails,
      notes,
      additionalContacts,
    };
  }

  // Each change below runs in a transaction and writes an audit_log row with who did it.
  async function setStatus(actorId, inquiryId, statusId) {
    return db.transaction(async (trx) => {
      const row = await trx("inquiry as i").join("contact as c", "c.contact_id", "i.contact_id").join("crm_status as s", "s.status_id", "c.status_id")
        .where("i.inquiry_id", inquiryId).forUpdate("c").first("c.contact_id", "s.status_name", "c.status_id");
      const next = await trx("crm_status").where({ status_id: Number(statusId) || 0 }).first();
      if (!row || !next) return false;
      if (row.status_id === next.status_id) return true;
      await trx("contact").where({ contact_id: row.contact_id }).update({ status_id: next.status_id });
      await audit(trx, { userId: actorId, action: "update", tableName: "contact", recordId: row.contact_id, details: { event: "crm_status_changed", inquiry_id: inquiryId, from: row.status_name, to: next.status_name } });
      return true;
    });
  }

  // Assigns a staff owner (or clears it). The route then emails the new owner.
  async function setOwner(actorId, inquiryId, ownerUserIdRaw) {
    const raw = String(ownerUserIdRaw || "").trim();
    const ownerId = raw === "" ? null : Number(raw);
    if (ownerId !== null && (!Number.isInteger(ownerId) || ownerId <= 0)) return { ok: false, error: "Choose a staff member from the list." };

    return db.transaction(async (trx) => {
      const row = await trx("inquiry as i").join("contact as c", "c.contact_id", "i.contact_id")
        .where("i.inquiry_id", inquiryId).forUpdate("c").first("c.contact_id", "c.owner_user_id");
      if (!row) return { ok: false, notFound: true };

      if (ownerId !== null) {
        const staff = await trx("staff_user as u").join("role as r", "r.role_id", "u.role_id")
          .where({ "u.user_id": ownerId, "u.is_active": true })
          .whereIn("r.role_name", ["admin", "editor", "viewer"])
          .first("u.user_id");
        if (!staff) return { ok: false, error: "Choose an active staff member." };
      }

      if (row.owner_user_id === ownerId) return { ok: true, changed: false, ownerUserId: ownerId };
      await trx("contact").where({ contact_id: row.contact_id }).update({ owner_user_id: ownerId });
      await audit(trx, {
        userId: actorId,
        action: "update",
        tableName: "contact",
        recordId: row.contact_id,
        details: { event: "crm_owner_changed", inquiry_id: inquiryId, from_owner: row.owner_user_id, to_owner: ownerId },
      });
      return { ok: true, changed: true, ownerUserId: ownerId };
    });
  }

  // Internal staff note on the contact (never shown to the public).
  async function addNote(actorId, inquiryId, textRaw) {
    const noteText = String(textRaw || "").replace(/\r\n?/g, "\n").trim();
    if (!noteText || noteText.length > 4000) return { ok: false, error: "Enter a note (1 to 4,000 characters)." };

    return db.transaction(async (trx) => {
      const inq = await trx("inquiry as i").join("contact as c", "c.contact_id", "i.contact_id")
        .where("i.inquiry_id", inquiryId).forUpdate("c").first("c.contact_id");
      if (!inq) return { ok: false, notFound: true };
      const { n } = await trx("contact_note").where({ contact_id: inq.contact_id }).max({ n: "note_num" }).first();
      const [created] = await trx("contact_note").insert({
        contact_id: inq.contact_id,
        note_num: (n || 0) + 1,
        note_text: noteText,
        author_user_id: actorId,
      }).returning("note_id");
      await audit(trx, {
        userId: actorId,
        action: "create",
        tableName: "contact_note",
        recordId: created.note_id,
        details: { event: "crm_note_added", inquiry_id: inquiryId },
      });
      return { ok: true, noteId: created.note_id };
    });
  }

  // Extra person at the same organization. Validated here, numbered per contact, then audited.
  async function addAdditionalContact(actorId, inquiryId, { firstName, lastName, email, phone, roleTitle }) {
    const first = String(firstName || "").trim();
    const last = String(lastName || "").trim();
    const em = String(email || "").trim().toLowerCase() || null;
    const ph = String(phone || "").trim() || null;
    const role = String(roleTitle || "").trim() || null;
    if (!first || !last || first.length > 80 || last.length > 80) {
      return { ok: false, error: "First and last name are required (up to 80 characters each)." };
    }
    if (em && (!EMAIL_RE.test(em) || em.length > 254)) return { ok: false, error: "Enter a valid email address." };
    if (ph && ph.length > 30) return { ok: false, error: "Phone must be 30 characters or fewer." };
    if (role && role.length > 100) return { ok: false, error: "Role/title must be 100 characters or fewer." };

    return db.transaction(async (trx) => {
      const inq = await trx("inquiry as i").join("contact as c", "c.contact_id", "i.contact_id")
        .where("i.inquiry_id", inquiryId).forUpdate("c").first("c.contact_id");
      if (!inq) return { ok: false, notFound: true };
      const { n } = await trx("additional_contact").where({ contact_id: inq.contact_id }).max({ n: "addl_num" }).first();
      const [created] = await trx("additional_contact").insert({
        contact_id: inq.contact_id,
        addl_num: (n || 0) + 1,
        first_name: first,
        last_name: last,
        email: em,
        phone: ph,
        role_title: role,
      }).returning("additional_contact_id");
      await audit(trx, {
        userId: actorId,
        action: "create",
        tableName: "additional_contact",
        recordId: created.additional_contact_id,
        details: { event: "crm_additional_contact_added", inquiry_id: inquiryId },
      });
      return { ok: true, additionalContactId: created.additional_contact_id };
    });
  }

  return {
    listStatuses, listFilters, listInquiries, listExportRows, getInquiry,
    setStatus, setOwner, addNote, addAdditionalContact, PAGE_SIZE,
  };
}

module.exports = { createCrm };
