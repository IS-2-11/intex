// C-01 (staff side): reading inquiries for /admin/inquiries and changing the CRM status of the
// person behind one. The status lives on the contact (contact.status_id), so changing it from one
// inquiry changes it for all of that person's inquiries.
"use strict";

const { audit } = require("./audit");

const PAGE_SIZE = 25;

function createCrm({ db }) {
  const listStatuses = () => db("crm_status").select("status_id", "status_name").orderBy("sort_order");

  // filter: { status: "<status_id>" | "spam" | "" , page }. Spam is hidden unless asked for.
  async function listInquiries({ status = "", page = 1 }) {
    const q = db("inquiry as i")
      .join("contact as c", "c.contact_id", "i.contact_id")
      .join("inquiry_type as it", "it.inquiry_type_id", "i.inquiry_type_id")
      .join("crm_status as s", "s.status_id", "c.status_id")
      .leftJoin("organization as o", "o.organization_id", "c.organization_id");
    if (status === "spam") q.where("i.is_spam", true);
    else {
      q.where("i.is_spam", false);
      if (/^\d+$/.test(status)) q.where("c.status_id", Number(status));
    }
    const [{ n }] = await q.clone().count({ n: "*" });
    const pages = Math.max(1, Math.ceil(Number(n) / PAGE_SIZE));
    const p = Math.min(Math.max(1, page), pages);
    const rows = await q
      .select("i.inquiry_id", "i.submitted_at", "i.is_spam", "i.first_response_at", "it.type_name", "c.first_name", "c.last_name", "o.org_name", "s.status_name")
      .orderBy([{ column: "i.submitted_at", order: "desc" }, { column: "i.inquiry_id", order: "desc" }])
      .limit(PAGE_SIZE).offset((p - 1) * PAGE_SIZE);
    return { rows, page: p, pages, total: Number(n) };
  }

  async function getInquiry(id) {
    const inquiry = await db("inquiry as i")
      .join("contact as c", "c.contact_id", "i.contact_id")
      .join("inquiry_type as it", "it.inquiry_type_id", "i.inquiry_type_id")
      .join("crm_status as s", "s.status_id", "c.status_id")
      .leftJoin("organization as o", "o.organization_id", "c.organization_id")
      .leftJoin("country as co", "co.country_id", "c.country_id")
      .leftJoin("giving_range as g", "g.giving_range_id", "i.giving_range_id")
      .where("i.inquiry_id", id)
      .first("i.inquiry_id", "i.submitted_at", "i.message", "i.is_spam", "i.source_page", "i.university_program", "i.first_response_at",
        "it.type_name", "c.contact_id", "c.first_name", "c.last_name", "c.email", "c.phone", "c.job_title", "c.state_region",
        "c.newsletter_opt_in", "c.status_id", "s.status_name", "o.org_name", "co.country_name", "g.range_label");
    if (!inquiry) return null;
    const [pillars, supportTypes, emails] = await Promise.all([
      db("inquiry_pillar as ip").join("pillar as p", "p.pillar_id", "ip.pillar_id").where("ip.inquiry_id", id).orderBy("p.pillar_id").pluck("p.pillar_name"),
      db("inquiry_support_type as s").join("support_type as t", "t.support_type_id", "s.support_type_id").where("s.inquiry_id", id).orderBy("t.support_type_id").pluck("t.support_name"),
      db("email_log as e").join("email_type as t", "t.email_type_id", "e.email_type_id").where("e.inquiry_id", id)
        .select("e.email_id", "t.type_name", "e.to_address", "e.sent_at", "e.delivery_status").orderBy("e.email_id", "desc"),
    ]);
    return { ...inquiry, pillars, supportTypes, emails };
  }

  // Returns false when the inquiry or status doesn't exist. Audit row: old and new status names only.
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

  return { listStatuses, listInquiries, getInquiry, setStatus, PAGE_SIZE };
}

module.exports = { createCrm };
