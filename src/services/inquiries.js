// Database work for the inquiry form: reading the dropdown lists and saving a submission.
//
// Everything uses Knex with bindings (never string-built SQL). The save is ONE transaction, so a
// failure half-way (for example on the pillar rows) can't leave an inquiry without its details.
"use strict";

// Which contact_type and org_type a new contact gets, by inquiry type. Looked up by NAME because
// the database assigns the ids. "Other" inquirers become the generic "Inquirer" contact type.
const CONTACT_TYPE_FOR = {
  Donor: "Donor",
  Funder: "Funder",
  University: "University",
  Business: "Business",
  "Volunteer/mentor": "Volunteer/mentor",
  Other: "Inquirer",
};
// The form doesn't ask for an organization type, so we infer it. Staff can correct it in the CRM.
const ORG_TYPE_FOR = {
  University: "University",
  Business: "Business",
  Funder: "Foundation",
  Donor: "Other",
  "Volunteer/mentor": "Other",
  Other: "Other",
};

// Dropdown lists for the form. Small tables, so we read them on every request instead of caching.
async function getFormLookups(db) {
  const [inquiryTypes, pillars, supportTypes, givingRanges, countries] = await Promise.all([
    db("inquiry_type").select({ id: "inquiry_type_id", name: "type_name" }).orderBy("inquiry_type_id"),
    db("pillar").select({ id: "pillar_id", name: "pillar_name" }).orderBy("pillar_id"),
    db("support_type").select({ id: "support_type_id", name: "support_name" }).orderBy("support_type_id"),
    db("giving_range").select({ id: "giving_range_id", name: "range_label" }).orderBy("min_usd"),
    // "Other" last so the common countries stay at the top; the rest alphabetical.
    db("country").select({ id: "country_id", name: "country_name" }).orderByRaw("(country_name = 'Other'), country_name"),
  ]);
  return { inquiryTypes, pillars, supportTypes, givingRanges, countries };
}

async function idByName(trx, table, idCol, nameCol, name) {
  const row = await trx(table).where(nameCol, name).first(idCol);
  if (!row) throw new Error(`Missing lookup row ${table}.${nameCol}=${name}; has db/seed.sql been run?`);
  return row[idCol];
}

// Finds or creates the organization by name (ignoring capitalisation). The unique index on
// lower(org_name) plus ON CONFLICT makes two simultaneous submissions safe.
async function findOrCreateOrganization(trx, name, orgTypeId) {
  const inserted = await trx.raw(
    `INSERT INTO organization (org_name, org_type_id) VALUES (?, ?)
     ON CONFLICT (lower(org_name)) DO NOTHING
     RETURNING organization_id`,
    [name, orgTypeId]
  );
  if (inserted.rows.length) return inserted.rows[0].organization_id;
  const existing = await trx.raw("SELECT organization_id FROM organization WHERE lower(org_name) = lower(?)", [name]);
  return existing.rows[0].organization_id;
}

/**
 * Saves one inquiry. `data` = { values, typeName, sourcePage, isSpam, mailer } from the route.
 * Returns { inquiryId, contactId }.
 */
async function saveInquiry(db, { values, typeName, sourcePage, isSpam, mailer = null, customAnswers = [] }) {
  return db.transaction(async (trx) => {
    const statusNewId = await idByName(trx, "crm_status", "status_id", "status_name", "New");
    const contactTypeId = await idByName(trx, "contact_type", "contact_type_id", "type_name", CONTACT_TYPE_FOR[typeName]);

    let organizationId = null;
    if (!values.individual && values.organization) {
      const orgTypeId = await idByName(trx, "org_type", "org_type_id", "type_name", ORG_TYPE_FOR[typeName]);
      organizationId = await findOrCreateOrganization(trx, values.organization, orgTypeId);
    }

    // UPSERT the contact by lower(email) in ONE statement (atomic, so two simultaneous submissions
    // from the same person can't create two contacts).
    //
    // Workbook decision #14: a repeat submission attaches to the existing contact. Blank fields are
    // filled from the form; fields that already have a value are NEVER overwritten by the public
    // form (anyone could type someone else's email, so the form must not be able to change what
    // staff already know). COALESCE(NULLIF(btrim(old), ''), new) means "keep old unless it's blank".
    // Status, owner and contact type are never touched here (they belong to staff).
    // Newsletter: an opt-in sticks (OR), and the time is recorded the first time it is given.
    const contactResult = await trx.raw(
      `INSERT INTO contact
         (email, first_name, last_name, phone, job_title, organization_id, country_id, state_region,
          contact_type_id, status_id, newsletter_opt_in, newsletter_opt_in_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::boolean, CASE WHEN ?::boolean THEN now() ELSE NULL END)
       ON CONFLICT (lower(email)) DO UPDATE SET
         first_name      = COALESCE(NULLIF(btrim(contact.first_name), ''), EXCLUDED.first_name),
         last_name       = COALESCE(NULLIF(btrim(contact.last_name), ''), EXCLUDED.last_name),
         phone           = COALESCE(NULLIF(btrim(contact.phone), ''), EXCLUDED.phone),
         job_title       = COALESCE(NULLIF(btrim(contact.job_title), ''), EXCLUDED.job_title),
         organization_id = COALESCE(contact.organization_id, EXCLUDED.organization_id),
         country_id      = COALESCE(contact.country_id, EXCLUDED.country_id),
         state_region    = COALESCE(NULLIF(btrim(contact.state_region), ''), EXCLUDED.state_region),
         newsletter_opt_in    = contact.newsletter_opt_in OR EXCLUDED.newsletter_opt_in,
         newsletter_opt_in_at = CASE
                                  WHEN contact.newsletter_opt_in THEN contact.newsletter_opt_in_at
                                  WHEN EXCLUDED.newsletter_opt_in THEN EXCLUDED.newsletter_opt_in_at
                                  ELSE NULL END
       RETURNING contact_id`,
      [
        values.email,
        values.firstName,
        values.lastName,
        values.phone || null,
        values.individual ? null : values.jobTitle || null,
        organizationId,
        values.countryId,
        values.stateRegion || null,
        contactTypeId,
        statusNewId,
        values.newsletter,
        values.newsletter,
      ]
    );
    const contactId = contactResult.rows[0].contact_id;

    const [{ inquiry_id: inquiryId }] = await trx("inquiry")
      .insert({
        contact_id: contactId,
        inquiry_type_id: values.inquiryTypeId,
        giving_range_id: values.givingRangeId,
        university_program: values.universityProgram || null,
        message: values.message,
        ...(customAnswers.length ? { custom_answers: JSON.stringify(customAnswers) } : {}),
        consent_to_contact: true, // the form can't be saved without it (also a CHECK in the database)
        source_page: sourcePage,
        is_spam: isSpam,
      })
      .returning("inquiry_id");

    await trx("inquiry_pillar").insert(values.pillarIds.map((pillar_id) => ({ inquiry_id: inquiryId, pillar_id })));
    await trx("inquiry_support_type").insert(values.supportTypeIds.map((support_type_id) => ({ inquiry_id: inquiryId, support_type_id })));

    // Outbox: the email rows commit together with the inquiry (or not at all). Sending happens later.
    if (mailer) await mailer.enqueueInquiryEmails(trx, { inquiryId, toAddress: values.email, isSpam });

    return { inquiryId, contactId };
  });
}

module.exports = { getFormLookups, saveInquiry };
