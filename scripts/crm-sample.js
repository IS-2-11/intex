// Loads (or removes) a believable set of SAMPLE CRM records: organizations, contacts, inquiries,
// staff notes and additional contacts, so the CRM screens have something to show.
//
//   node scripts/crm-sample.js load      add the sample records (refuses if they are already there)
//   node scripts/crm-sample.js remove    delete every sample record again
//   node scripts/crm-sample.js status    count the sample records that are there now
//
// Reads DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD/DB_SSL exactly like the app (DB_SSL=true uses
// the RDS certificate in db/certs). The app's own login (srac_app) has enough rights.
//
// EVERYTHING HERE IS INVENTED. Every sample contact email is name+sample@example.com (example.com
// can never receive mail), which is also how `remove` finds them. Organization names are fictional;
// none are marked as public partners, so nothing shows on the public site. No email is sent.
// Owners and note authors are the database's active admin/editor staff, so no names are hard-coded.
// Dates are relative to the day it is loaded (inquiries spread over the last ~90 days).
"use strict";

const { loadConfig } = require("../src/config");
const { createDb } = require("../src/db/knex");
const { audit } = require("../src/services/audit");

const MARK = "+sample@example.com";
const DAY = 86400 * 1000;
const HOUR = 3600 * 1000;

const ORGS = [
  ["Harbor Light Foundation", "Foundation"],
  ["Westbrook Family Foundation", "Foundation"],
  ["Kestrel Ridge University", "University"],
  ["Lakeshore Institute of Technology", "University"],
  ["Sagebrush State University", "University"],
  ["Tidewater Builders Co.", "Business"],
  ["Bluefin Solar Supply", "Business"],
  ["Coral Reef Coffee Roasters", "Business"],
  ["Open Hands Relief", "NGO"],
  ["Clearwater Wells International", "NGO"],
  ["Pacific Literacy Network", "NGO"],
  ["Riverside Stake Humanitarian Committee", "Church"],
  ["Honiara Youth Skills Collective", "NGO"],
  ["Granite Peak Rotary Club", "Other"],
  ["Island Bridges Mentoring Partners", "Other"],
];

// Pillar slugs: ed = education, bn = basic-needs, jb = jobs.
// gift: index into giving ranges sorted by min_usd (0 = smallest). days: how long ago the first inquiry came in.
// more: later inquiries from the same contact, as [daysAgo, message, answered?].
const C = (o) => o;
const CONTACTS = [
  C({ first: "Rachel", last: "Thompson", org: 0, country: "US", region: "Utah", job: "Program Officer", ctype: "Funder", itype: "Funder", status: "Partner/Donor", pillars: ["ed", "bn"], support: ["Funding"], gift: 4, from: "/get-involved/donors", days: 84, news: true,
    msg: "Harbor Light Foundation funds community-led education and water projects in the Pacific. Our spring grant cycle opens soon and we would like to learn whether Solomon Rise could apply for a two-year grant for school supplies and rainwater tanks.",
    more: [[30, "Following up with the budget template for the grant application. Could you send last year's spending summary by pillar?", true]] }),
  C({ first: "Daniel", last: "Kim", org: 2, country: "US", region: "Idaho", job: "Associate Professor of Civil Engineering", ctype: "University", itype: "University", status: "In conversation", pillars: ["bn"], support: ["Student projects", "Expertise"], uni: "Civil Engineering capstone", from: "/get-involved/universities", days: 76, news: true,
    msg: "My senior capstone students design small water systems each year. We are looking for a real community partner for next semester's cohort and would love to scope a gravity-fed water project with your team.",
    more: [[21, "We have six students confirmed for January. Could we set up a video call with someone who has visited the Malaita sites?", true]] }),
  C({ first: "Maria", last: "Lopez", org: null, country: "US", region: "Arizona", job: null, ctype: "Donor", itype: "Donor", status: "Partner/Donor", pillars: ["ed"], support: ["Funding"], gift: 1, from: "/get-involved/donors", days: 70, news: true,
    msg: "I served a mission in the Solomon Islands years ago and would like to give monthly toward school fees for children in Honiara. How do I set that up?" }),
  C({ first: "James", last: "Whitaker", org: 5, country: "AU", region: "Queensland", job: "Operations Director", ctype: "Business", itype: "Business", status: "In conversation", pillars: ["jb", "bn"], support: ["In-kind", "Expertise"], from: "/get-involved/businesses", days: 66,
    msg: "Tidewater Builders has surplus roofing iron and hand tools from a finished project in Brisbane. We could ship a container if you have a use for it, and two of our foremen are willing to train local builders for a week." }),
  C({ first: "Aiko", last: "Tanaka", org: 3, country: "JP", region: "Tokyo", job: "Director of Global Programs", ctype: "University", itype: "University", status: "Contacted", pillars: ["ed", "jb"], support: ["Student projects"], uni: "Global Service Learning", from: "/get-involved/universities", days: 61,
    msg: "Our Global Service Learning program places small student teams with partner organizations for eight weeks in summer. Would Solomon Rise host a team working on small business record-keeping?" }),
  C({ first: "Samuel", last: "Ofori", org: 9, country: "GB", region: "London", job: "Partnerships Lead", ctype: "Partner", itype: "Other", status: "Partner/Donor", pillars: ["bn"], support: ["Expertise", "Funding"], from: "/contact", days: 58, news: true,
    msg: "Clearwater Wells International has worked on borehole maintenance in Guadalcanal. We would like to share our maintenance training materials and explore a joint project with your water team." }),
  C({ first: "Emily", last: "Carter", org: null, country: "NZ", region: "Auckland", job: "Retired teacher", ctype: "Volunteer/mentor", itype: "Volunteer/mentor", status: "In conversation", pillars: ["ed"], support: ["Mentoring"], from: "/get-involved", days: 55,
    msg: "I taught primary school literacy for 30 years and would be glad to mentor teachers online, one or two evenings a week. Is that something your education program could use?" }),
  C({ first: "Thomas", last: "Brennan", org: 1, country: "IE", region: "Dublin", job: "Trustee", ctype: "Funder", itype: "Funder", status: "Contacted", pillars: ["jb"], support: ["Funding"], gift: 3, from: "/get-involved/donors", days: 52,
    msg: "The Westbrook Family Foundation supports microenterprise in small island nations. Please send an overview of your jobs program and the businesses you currently support." }),
  C({ first: "Grace", last: "Liufau", org: 12, country: "SB", region: "Honiara", job: "Coordinator", ctype: "Partner", itype: "Other", status: "In conversation", pillars: ["jb", "ed"], support: ["Mentoring"], from: "/contact", days: 49,
    msg: "Our collective runs evening trade-skills classes for young people in Honiara. We would like to refer graduates to your jobs program and share classroom space if that helps.",
    more: [[12, "Twelve students finish carpentry training next month. Could your team meet them before then?", false]] }),
  C({ first: "Michael", last: "Russo", org: 6, country: "US", region: "California", job: "Founder & CEO", ctype: "Business", itype: "Business", status: "Contacted", pillars: ["bn", "jb"], support: ["In-kind"], from: "/get-involved/businesses", days: 46,
    msg: "Bluefin Solar Supply could donate 20 small solar lighting kits for households or a community workshop. Who should we talk to about shipping and customs?" }),
  C({ first: "Hannah", last: "Becker", org: null, country: "DE", region: "Bavaria", job: "Nurse", ctype: "Donor", itype: "Donor", status: "Closed", pillars: ["bn"], support: ["Funding"], gift: 0, from: "/get-involved/donors", days: 88,
    msg: "I would like to make a one-time gift toward clean water. Can I give in euros?" }),
  C({ first: "Joseph", last: "Taua", org: 14, country: "WS", region: "Apia", job: "Program Manager", ctype: "Volunteer/mentor", itype: "Volunteer/mentor", status: "Contacted", pillars: ["jb"], support: ["Mentoring", "Expertise"], from: "/get-involved", days: 40,
    msg: "Island Bridges pairs experienced Pacific business owners with new entrepreneurs. We have three mentors interested in working with small businesses in the Western Province." }),
  C({ first: "Olivia", last: "Nguyen", org: 4, country: "CA", region: "British Columbia", job: "Graduate student", ctype: "University", itype: "University", status: "New", pillars: ["ed"], support: ["Student projects"], uni: "Master of Public Health", from: "/get-involved/universities", days: 19,
    msg: "I am a public health graduate student looking for a practicum on school sanitation. Would your team be open to a remote research partnership next term?" }),
  C({ first: "Benjamin", last: "Harris", org: 13, country: "US", region: "Colorado", job: "Club President", ctype: "Donor", itype: "Donor", status: "Partner/Donor", pillars: ["ed"], support: ["Funding"], gift: 2, from: "/get-involved/donors", days: 63, news: true,
    msg: "Granite Peak Rotary voted to support a school project overseas this year. We can raise around $5,000. Do you have a classroom or library project that size?",
    more: [[17, "Our club raised $5,400. Please send the wiring details or a donation link we can share at our meeting.", true]] }),
  C({ first: "Priya", last: "Sharma", org: null, country: "SG", region: "Singapore", job: "Data analyst", ctype: "Volunteer/mentor", itype: "Volunteer/mentor", status: "New", pillars: ["jb"], support: ["Expertise"], from: "/get-involved", days: 11,
    msg: "I can help small businesses set up simple spreadsheets for sales and costs. I have about four hours a week to volunteer remotely." }),
  C({ first: "Lucas", last: "Moreau", org: 7, country: "FR", region: "Lyon", job: "Sourcing Manager", ctype: "Business", itype: "Business", status: "New", pillars: ["jb"], support: ["Expertise"], from: "/get-involved/businesses", days: 9,
    msg: "Coral Reef Coffee Roasters is exploring small-farm sourcing in the Pacific. Do any of the businesses you support grow coffee or cacao?" }),
  C({ first: "Sarah", last: "Mitchell", org: 11, country: "US", region: "Utah", job: "Humanitarian Specialist", ctype: "Partner", itype: "Other", status: "In conversation", pillars: ["bn", "ed"], support: ["Funding", "In-kind"], from: "/contact", days: 44, news: true,
    msg: "Our stake humanitarian committee is assembling hygiene kits and school kits this spring. We would like to send them where they are most needed. Could you tell us how many families your programs reach?" }),
  C({ first: "David", last: "Pitakaka", org: null, country: "SB", region: "Malaita", job: "Teacher", ctype: "Inquirer", itype: "Other", status: "Contacted", pillars: ["ed"], support: [], from: "/contact", days: 35,
    msg: "I teach Year 4 in a village school in Malaita. Our classroom roof leaks in the wet season. Is there a way for our school committee to ask for help?" }),
  C({ first: "Isabella", last: "Rossi", org: null, country: "AU", region: "Victoria", job: "Accountant", ctype: "Donor", itype: "Donor", status: "New", pillars: ["bn"], support: ["Funding"], gift: 1, from: "/get-involved/donors", days: 13,
    msg: "Are donations to Solomon Rise tax deductible in Australia? I would like to give before the end of the financial year." }),
  C({ first: "Ethan", last: "Brooks", org: 2, country: "US", region: "Idaho", job: "Student", ctype: "University", itype: "University", status: "Contacted", pillars: ["bn"], support: ["Student projects"], uni: "Civil Engineering capstone", from: "/get-involved/universities", days: 27,
    msg: "I am on Professor Kim's capstone team. Do you have rainfall data or photos of the existing water tanks we could use for our design?" }),
  C({ first: "Chloe", last: "Anderson", org: 10, country: "US", region: "Washington", job: "Executive Director", ctype: "Partner", itype: "Other", status: "Contacted", pillars: ["ed"], support: ["Expertise"], from: "/contact", days: 32,
    msg: "Pacific Literacy Network publishes early reading books in Pijin. We would be glad to send a set of readers for the schools you work with." }),
  C({ first: "Nathan", last: "Fiifi", org: null, country: "NZ", region: "Wellington", job: "Software engineer", ctype: "Volunteer/mentor", itype: "Volunteer/mentor", status: "New", pillars: ["jb", "ed"], support: ["Mentoring"], from: "/get-involved", days: 5,
    msg: "I grew up in Gizo and now work in software in Wellington. I would like to mentor young people interested in IT careers." }),
  C({ first: "Laura", last: "Jensen", org: 8, country: "NO", region: "Oslo", job: "Grants Coordinator", ctype: "Funder", itype: "Funder", status: "In conversation", pillars: ["bn"], support: ["Funding"], gift: 4, from: "/get-involved/donors", days: 57,
    msg: "Open Hands Relief has emergency funds for cyclone preparedness in the Pacific. Could your basic needs program use support for water storage before the next season?" }),
  C({ first: "Kevin", last: "Osei", org: null, country: "CA", region: "Ontario", job: null, ctype: "Donor", itype: "Donor", status: "Partner/Donor", pillars: ["jb"], support: ["Funding"], gift: 2, from: "/get-involved/donors", days: 81,
    msg: "I would like to sponsor startup costs for one small business. What does a typical first loan or grant cover?" }),
  C({ first: "Sophie", last: "Clarke", org: 3, country: "GB", region: "Manchester", job: "Lecturer in Development Studies", ctype: "University", itype: "University", status: "Closed", pillars: ["ed"], support: ["Student projects"], uni: "Development Studies", from: "/get-involved/universities", days: 87,
    msg: "We are planning a research module on rural schooling. Could students interview your staff remotely?" }),
  C({ first: "Matthew", last: "Riley", org: null, country: "US", region: "Texas", job: "Retired engineer", ctype: "Volunteer/mentor", itype: "Volunteer/mentor", status: "New", pillars: ["bn"], support: ["Expertise"], from: "/get-involved", days: 16,
    msg: "I spent my career in municipal water treatment and would be happy to review designs or answer technical questions for your water projects." }),
  C({ first: "Ana", last: "Silva", org: null, country: "BR", region: "Sao Paulo", job: "Photographer", ctype: "Inquirer", itype: "Other", status: "New", pillars: ["ed", "bn", "jb"], support: [], from: "direct", days: 3,
    msg: "I am planning a documentary trip to the Solomon Islands next year. Would your organization be open to a short interview about your work?" }),
  // Spam (flagged by the form's checks); the CRM hides these unless "spam" is chosen.
  C({ first: "Win", last: "Prize", org: null, country: "ZZ", region: null, job: null, ctype: "Inquirer", itype: "Other", status: "New", pillars: [], support: [], from: "direct", days: 24, spam: true,
    msg: "CONGRATULATIONS you have been selected for our exclusive SEO package!!! Click our link to claim 10,000 backlinks today." }),
  C({ first: "Crypto", last: "Desk", org: null, country: "ZZ", region: null, job: null, ctype: "Inquirer", itype: "Other", status: "New", pillars: [], support: [], from: "direct", days: 15, spam: true,
    msg: "Guaranteed returns on our new token. Reply with your wallet address to receive free airdrop." }),
  C({ first: "Cheap", last: "Watches", org: null, country: "ZZ", region: null, job: null, ctype: "Inquirer", itype: "Other", status: "New", pillars: [], support: [], from: "direct", days: 6, spam: true,
    msg: "Luxury replica watches at wholesale prices. Free shipping worldwide. Visit our store now." }),
];

const PILLARS = { ed: "education", bn: "basic-needs", jb: "jobs" };

// Staff notes by how far along the contact is.
const NOTES = {
  Contacted: ["Sent a thank-you reply and our program overview. Waiting to hear back."],
  "In conversation": [
    "Intro call went well. They want a short written summary of current projects and costs.",
    "Sent the summary and photos from the last field visit. Follow up in two weeks.",
  ],
  "Partner/Donor": [
    "Intro call held. Agreed on the scope and how we will report back.",
    "Commitment confirmed. Added to the quarterly donor update list.",
    "Shared the first progress report from the field team.",
  ],
  Closed: ["Answered their question. No further action needed for now."],
};

const ADDITIONAL = [
  [0, "Mark", "Ellison", "Grants Manager"],
  [3, "Fiona", "Walsh", "Logistics Coordinator"],
  [5, "Peter", "Nakamura", "Field Trainer"],
  [13, "Linda", "Harris", "Club Treasurer"],
  [16, "Robert", "Chang", "Committee Member"],
  [22, "Ingrid", "Solberg", "Finance Officer"],
];

const slug = (s) => s.toLowerCase().replace(/[^a-z]+/g, "");
const sampleEmail = (c) => `${slug(c.first)}.${slug(c.last)}${MARK}`;

async function lookups(trx) {
  const map = async (table, key, id) => Object.fromEntries((await trx(table).select(key, id)).map((r) => [r[key], r[id]]));
  return {
    orgType: await map("org_type", "type_name", "org_type_id"),
    country: await map("country", "iso_code", "country_id"),
    contactType: await map("contact_type", "type_name", "contact_type_id"),
    status: await map("crm_status", "status_name", "status_id"),
    inquiryType: await map("inquiry_type", "type_name", "inquiry_type_id"),
    pillar: await map("pillar", "slug", "pillar_id"),
    support: await map("support_type", "support_name", "support_type_id"),
    giving: (await trx("giving_range").select("giving_range_id").orderBy("min_usd")).map((r) => r.giving_range_id),
  };
}

function need(value, what) {
  if (value === undefined) throw new Error(`Missing lookup value: ${what}. Has db/seed.sql been applied?`);
  return value;
}

async function countSample(db) {
  const contacts = db("contact").whereRaw("lower(email) LIKE ?", [`%${MARK}`]).select("contact_id");
  const inquiries = db("inquiry").whereIn("contact_id", contacts).select("inquiry_id");
  const n = async (q) => Number((await q.count({ n: "*" }).first()).n);
  return {
    organizations: await n(db("organization").whereIn("org_name", ORGS.map((o) => o[0]))),
    contacts: await n(db("contact").whereIn("contact_id", contacts)),
    inquiries: await n(db("inquiry").whereIn("inquiry_id", inquiries)),
    notes: await n(db("contact_note").whereIn("contact_id", contacts)),
    additionalContacts: await n(db("additional_contact").whereIn("contact_id", contacts)),
  };
}

async function load(db, { now = Date.now() } = {}) {
  return db.transaction(async (trx) => {
    const existing = await trx("contact").whereRaw("lower(email) LIKE ?", [`%${MARK}`]).first("contact_id");
    if (existing) throw new Error("Sample CRM records are already loaded. Run `remove` first to reload them.");
    const L = await lookups(trx);

    const staff = await trx("staff_user as u").join("role as r", "r.role_id", "u.role_id")
      .where("u.is_active", true).whereIn("r.role_name", ["admin", "editor"])
      .orderBy("u.user_id").pluck("u.user_id");
    const staffAt = (i) => (staff.length ? staff[i % staff.length] : null);

    const orgIds = [];
    for (const [name, type] of ORGS) {
      const found = await trx("organization").whereRaw("lower(org_name) = lower(?)", [name]).first("organization_id");
      if (found) { orgIds.push(found.organization_id); continue; }
      const [row] = await trx("organization").insert({ org_name: name, org_type_id: need(L.orgType[type], `org_type ${type}`), is_public_partner: false }).returning("organization_id");
      orgIds.push(row.organization_id);
    }

    let inquiries = 0;
    let notes = 0;
    const contactIds = [];
    for (const [i, c] of CONTACTS.entries()) {
      const firstAt = now - c.days * DAY - ((i * 37) % 9) * HOUR;
      const answered = c.status !== "New";
      const owner = c.spam ? null : c.status === "New" && i % 2 ? null : staffAt(i);
      const [contact] = await trx("contact").insert({
        email: sampleEmail(c),
        first_name: c.first,
        last_name: c.last,
        phone: c.spam ? null : `+${[1, 61, 64, 677][i % 4]} 555 01${String(i).padStart(2, "0")}`,
        job_title: c.job,
        organization_id: c.org === null ? null : orgIds[c.org],
        country_id: need(L.country[c.country], `country ${c.country}`),
        state_region: c.region,
        contact_type_id: need(L.contactType[c.ctype], `contact_type ${c.ctype}`),
        status_id: need(L.status[c.status], `crm_status ${c.status}`),
        owner_user_id: owner,
        newsletter_opt_in: Boolean(c.news),
        newsletter_opt_in_at: c.news ? new Date(firstAt) : null,
      }).returning("contact_id");
      const contactId = contact.contact_id;
      contactIds.push(contactId);

      const all = [[c.days, c.msg, answered, firstAt], ...(c.more || []).map(([d, m, a]) => [d, m, a, now - d * DAY])];
      for (const [, message, isAnswered, at] of all) {
        const donorLike = c.itype === "Donor" || c.itype === "Funder";
        const [inq] = await trx("inquiry").insert({
          contact_id: contactId,
          submitted_at: new Date(at),
          inquiry_type_id: need(L.inquiryType[c.itype], `inquiry_type ${c.itype}`),
          giving_range_id: donorLike && c.gift !== undefined ? need(L.giving[c.gift], `giving_range #${c.gift}`) : null,
          university_program: c.itype === "University" ? c.uni || null : null,
          message,
          consent_to_contact: true,
          source_page: c.from,
          first_response_at: isAnswered ? new Date(at + (4 + ((i * 13) % 44)) * HOUR) : null,
          is_spam: Boolean(c.spam),
        }).returning("inquiry_id");
        inquiries += 1;
        for (const p of c.pillars) await trx("inquiry_pillar").insert({ inquiry_id: inq.inquiry_id, pillar_id: need(L.pillar[PILLARS[p]], `pillar ${p}`) });
        for (const s of c.support) await trx("inquiry_support_type").insert({ inquiry_id: inq.inquiry_id, support_type_id: need(L.support[s], `support_type ${s}`) });
      }

      const texts = NOTES[c.status] || [];
      for (const [n, text] of texts.entries()) {
        const author = owner || staffAt(i);
        if (!author) break; // no staff to sign the note
        const at = Math.min(now - HOUR, firstAt + (2 + n * 9) * DAY);
        await trx("contact_note").insert({ contact_id: contactId, note_num: n + 1, note_text: text, author_user_id: author, created_at: new Date(at) });
        notes += 1;
      }
    }

    for (const [ci, first, last, role] of ADDITIONAL) {
      await trx("additional_contact").insert({
        contact_id: contactIds[ci], addl_num: 1, first_name: first, last_name: last,
        email: `${slug(first)}.${slug(last)}${MARK}`, phone: null, role_title: role,
      });
    }

    await audit(trx, { userId: null, action: "create", tableName: "contact", details: { event: "crm_sample_load", contacts: contactIds.length, inquiries } });
    return { organizations: orgIds.length, contacts: contactIds.length, inquiries, notes, additionalContacts: ADDITIONAL.length, staffUsed: staff.length };
  });
}

async function remove(db) {
  return db.transaction(async (trx) => {
    const contactIds = await trx("contact").whereRaw("lower(email) LIKE ?", [`%${MARK}`]).pluck("contact_id");
    const inquiryIds = contactIds.length ? await trx("inquiry").whereIn("contact_id", contactIds).pluck("inquiry_id") : [];
    const del = (table, col, ids) => (ids.length ? trx(table).whereIn(col, ids).del() : 0);

    // Anything staff did to the sample inquiries after loading (replies, AI suggestions, update links).
    const triageIds = inquiryIds.length ? await trx("ai_triage").whereIn("inquiry_id", inquiryIds).pluck("triage_id") : [];
    await del("triage_override", "triage_id", triageIds);
    await del("ai_triage", "inquiry_id", inquiryIds);
    await del("ai_draft", "inquiry_id", inquiryIds);
    await del("contact_update_link", "inquiry_id", inquiryIds);
    await del("email_log", "inquiry_id", inquiryIds);
    const removedInquiries = await del("inquiry", "inquiry_id", inquiryIds); // pillars/support types cascade
    const removedNotes = await del("contact_note", "contact_id", contactIds);
    const removedAdditional = await del("additional_contact", "contact_id", contactIds);
    await del("gift", "contact_id", contactIds);
    const removedContacts = await del("contact", "contact_id", contactIds);

    // Sample organizations, but only ones nothing else uses any more.
    const removedOrgs = await trx("organization")
      .whereIn("org_name", ORGS.map((o) => o[0]))
      .whereNotExists(function () { this.select(trx.raw("1")).from("contact as c").whereRaw("c.organization_id = organization.organization_id"); })
      .del();

    if (removedContacts || removedOrgs) {
      await audit(trx, { userId: null, action: "delete", tableName: "contact", details: { event: "crm_sample_remove", contacts: removedContacts, inquiries: removedInquiries } });
    }
    return { organizations: removedOrgs, contacts: removedContacts, inquiries: removedInquiries, notes: removedNotes, additionalContacts: removedAdditional };
  });
}

async function main() {
  const cmd = process.argv[2];
  if (!["load", "remove", "status"].includes(cmd)) {
    console.error("Usage: node scripts/crm-sample.js load | remove | status");
    process.exit(2);
  }
  const env = process.env;
  const config = loadConfig({ ...env, SESSION_SECRET: env.SESSION_SECRET || "x".repeat(32) });
  const db = createDb(config);
  try {
    console.log(`Database: ${config.db.host} / ${config.db.database} as ${config.db.user}`);
    const result = cmd === "load" ? await load(db) : cmd === "remove" ? await remove(db) : await countSample(db);
    console.log(`${cmd}:`, result);
    if (cmd === "load" && !result.staffUsed) console.log("Note: no active admin/editor staff found, so contacts have no owner and no notes were added.");
  } catch (err) {
    console.error(`Failed: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await db.destroy();
  }
}

if (require.main === module) main();

module.exports = { load, remove, countSample, CONTACTS, ORGS, MARK };
