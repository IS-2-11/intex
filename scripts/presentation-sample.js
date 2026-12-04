// Loads (or removes) the PRESENTATION sample set: branded sample businesses with monthly reports,
// two published stories per pillar (each with consent and a stock photo), four named contacts for the
// Contact page, and two years of yearly spending for the financial reports page. Also loads the fictional About-page profiles
// (scripts/sample-profiles.js) if they are not there yet.
//
//   node scripts/presentation-sample.js load      add everything (refuses if it is already there)
//   node scripts/presentation-sample.js remove    delete everything this script added, and undo what it changed
//   node scripts/presentation-sample.js status    count what is there now
//
// Reads DB_* settings exactly like the app (see scripts/crm-sample.js). Photos go to the same storage
// as field photos (PHOTOS_BUCKET on AWS, var/photos locally) and are served through /photos/:id only
// when the photo_publishable view allows it, like every field photo.
//
// EVERYTHING HERE IS INVENTED. The people, stories, businesses and numbers are fictional; the photos
// are free stock photos (Unsplash License, credited in each caption), not photos of SRCA's work.
// How the sample rows are marked (and how `remove`/`status` find them):
//   - programs: one of the names below AND a description that starts with "[Sample]";
//   - field entries: client_uuid starts with 5b5b5b5b-0000-4000-8000- (phones never make these);
//   - photos: photo_uuid starts with "presentation-sample-";
//   - stories: one of the titles below on a sample entry; consents: only those linked to sample
//     stories/photos, and every one has "(sample)" in its last name;
//   - contacts: team_member rows whose public_email ends in .sample@example.org;
//   - spending: the exact (year, category, area, amount) rows below; `load` refuses if real spending
//     already exists for those years, so the dashboard never mixes real and invented figures.
// `load` hides (unpublishes) other businesses marked "[Sample]" or "[Demo]" so only one set of sample
// businesses shows; their ids are kept in the audit log and `remove` publishes them again.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { loadConfig } = require("../src/config");
const { createDb } = require("../src/db/knex");
const { audit } = require("../src/services/audit");
const { createPhotoStorage } = require("../src/services/photoStorage");
const sampleProfiles = require("./sample-profiles");

const UUID_PREFIX = "5b5b5b5b-0000-4000-8000-";
const UUID_LIKE = `${UUID_PREFIX}%`;
const PHOTO_PREFIX = "presentation-sample-";
const DESC_PREFIX = "[Sample] ";
const PHOTO_DIR = path.join(__dirname, "sample-photos");
const DAY = 86400 * 1000;

// ---------------------------------------------------------------------------------------------
// Businesses (Jobs pillar). Description: a tagline line, a blank line, the story, then "Products:".
// monthly_cost_target is the business's monthly costs in SBD (its "breakeven" point).
// reports: [months ago, employees, hours worked, revenue, costs], all approved.
// ---------------------------------------------------------------------------------------------
const BUSINESSES = [
  {
    key: "coconut", name: "Buala Gold Coconut Oil", province: "Isabel", place: "Buala, Santa Isabel", lat: -8.1450, lon: 159.5920,
    start: "2026-01-12", cost: 9000,
    desc: "Cold-pressed virgin coconut oil, made in Buala.\n\nSix families from three villages pool their coconuts and press them by hand at a shared workshop. The co-op started with one press and a borrowed shed, and now sells bottled oil at the Buala market, to two Honiara shops and to a guest house on Santa Isabel.\n\nProducts: virgin coconut oil (250 ml and 1 litre), coconut soap, copra for the export buyer.",
    reports: [[5, 3, 210, 4200, 6100], [4, 4, 260, 5600, 6400], [3, 4, 300, 6900, 6600], [2, 5, 330, 7800, 6900], [1, 6, 380, 8900, 7200]],
  },
  {
    key: "timber", name: "Gizo Timberworks", province: "Western", place: "Gizo, Western Province", lat: -8.1030, lon: 156.8400,
    start: "2025-11-03", cost: 15000,
    desc: "School desks and furniture, built by local apprentices.\n\nA master carpenter and five apprentices build desks, benches and shelving for schools and clinics in the Western Province, using sustainably milled local timber. Each apprentice finishes a 12-month course with their own set of tools.\n\nProducts: school desks and benches, bookshelves, clinic beds, repair work.",
    reports: [[5, 4, 300, 9800, 13900], [4, 5, 340, 11800, 14200], [3, 5, 360, 12900, 14400], [2, 6, 410, 14700, 14800], [1, 6, 430, 16200, 15100]],
  },
  {
    key: "stitch", name: "Honiara Stitch Studio", province: "Guadalcanal", place: "Honiara outskirts", lat: -9.4380, lon: 159.9500,
    start: "2025-10-06", cost: 8500,
    desc: "School uniforms and market bags, sewn by a women-led team.\n\nEight women who learned to sew at a church training course now run their own studio on the edge of Honiara. Schools order uniforms each term, and the team fills the quiet months with reusable market bags made from offcuts.\n\nProducts: school uniforms, reusable market bags, church choir shirts, alterations.",
    reports: [[5, 5, 420, 6100, 8100], [4, 6, 480, 7400, 8300], [3, 7, 520, 8600, 8400], [2, 8, 560, 9300, 8600], [1, 8, 580, 9900, 8700]],
  },
  {
    key: "fish", name: "Noro Sun-Dried Fish", province: "Western", place: "Noro, New Georgia", lat: -8.2360, lon: 157.1990,
    start: "2026-03-02", cost: 6000,
    desc: "Solar-dried reef fish that keeps through the dry season.\n\nA fishing group from Noro built a covered solar drying rack, so their catch no longer spoils before it reaches the market. Dried fish keeps for weeks, which lets the group sell in Munda and Honiara instead of only on the day of the catch.\n\nProducts: sun-dried reef fish, smoked tuna strips, fresh catch on market days.",
    reports: [[4, 3, 160, 2900, 4800], [3, 4, 200, 3900, 5200], [2, 4, 220, 4700, 5500], [1, 5, 250, 5600, 5800]],
  },
];

// Fallback projects, only created when the database has no published project for that pillar.
const FALLBACK_PROJECTS = {
  education: { name: "Auki Reading Corners", province: "Malaita", place: "Auki, Malaita", lat: -8.7676, lon: 160.7034, start: "2026-02-09",
    desc: "Reading corners with donated books in village primary schools, run by volunteer teachers." },
  "basic-needs": { name: "Visale Rainwater Tanks", province: "Guadalcanal", place: "Visale, Guadalcanal", lat: -9.5833, lon: 159.7833, start: "2026-01-19",
    desc: "Rainwater tanks and gutters for households that walk far to fetch clean water." },
};

// ---------------------------------------------------------------------------------------------
// Stories: two per pillar. program: a business key above, or a pillar slug (= that pillar's project).
// photo: file in scripts/sample-photos/, with its Unsplash credit. people: who is in the photo
// (consent needed); minor: a child is in the photo (needs a minor's consent with a guardian).
// teller: the (fictional) person whose story it is; their consent is linked to the story.
// ---------------------------------------------------------------------------------------------
const STORIES = [
  {
    key: "reading-corner", program: "education", days: 34,
    title: "A reading corner opens its doors",
    body: "When the new reading corner opened, the shelves held forty books. By the end of the first week, every one of them had been borrowed at least once.\n\n“Before, the only book at home was the Bible,” says one mother whose two sons now take turns reading aloud after dinner. Volunteer teachers run a storytime twice a week, and older pupils help the younger ones sound out words in English and Pijin.\n\nThe school hopes to double the collection next term, with more books written by Pacific authors.",
    teller: ["Rose", "Maelasi (sample)"],
    photo: { file: "education-reading.webp", alt: "Children sitting close together on the floor, reading picture books", credit: "Sample stock photo, Unsplash (@hajjidirir)", people: true, minor: true,
      subject: ["Joel", "Maelasi (sample)", { guardian: ["Rose", "Maelasi (sample)", "Mother"] }] },
  },
  {
    key: "exercise-books", program: "education", days: 12,
    title: "Exercise books for a new term",
    body: "For many families, the cost of exercise books and pens is the reason a child stays home in the first weeks of term.\n\nThis term, the program gave every pupil in two village schools a starter pack: four exercise books, pencils, a ruler and a reading book to keep. Teachers say attendance in the first month was the best they can remember.\n\n“The children came on day one, ready to write,” says the head teacher.",
    teller: ["Daniel", "Kokoa (sample)"],
    photo: { file: "education-classroom.webp", alt: "A simple classroom with rows of wooden desks and chairs", credit: "Sample stock photo, Unsplash (@introspectivedsgn)", people: true, minor: false,
      subject: ["Daniel", "Kokoa (sample)"] },
  },
  {
    key: "water-tanks", program: "basic-needs", days: 41,
    title: "Three tanks, fourteen households",
    body: "Families in the hamlet used to walk forty minutes each way to the river for water, usually before school.\n\nNow three rainwater tanks sit on raised stands in the middle of the hamlet, fed by new gutters on the church and two family homes. A water committee of four volunteers checks the taps and cleans the gutters after every storm.\n\n“My daughter gets to school on time now,” says one father. “And we are not sick as often.”",
    teller: ["Peter", "Riogano (sample)"],
    photo: { file: "basic-needs-tanks.webp", alt: "Green rainwater tanks standing on a raised platform", credit: "Sample stock photo, Unsplash (@divaris)", people: false },
  },
  {
    key: "tap", program: "basic-needs", days: 9,
    title: "A tap closer to home",
    body: "The new standpipe at the edge of the village is a small thing: one tap, a concrete basin and a drain. But it means clean water is now five minutes from every home.\n\nVolunteers dug the pipe trench by hand over three weekends, and the program supplied the pipe, fittings and a plumber for the connection. The village set a simple rule: the tap is turned off after every use, and everyone takes a turn keeping the basin clean.",
    teller: ["Ellen", "Tausinga (sample)"],
    photo: { file: "basic-needs-tap.webp", alt: "Water running from an outdoor tap into a basin", credit: "Sample stock photo, Unsplash (@rundachoo)", people: false },
  },
  {
    key: "uniforms", program: "stitch", days: 27,
    title: "Stitching a school year",
    body: "Two years ago, none of the women at Honiara Stitch Studio owned a sewing machine. This term they delivered 320 school uniforms to four schools, on time.\n\nThe studio's members trained together at a church course, then pooled small savings and a startup grant to rent a room and buy three machines. Each member is paid by the piece, and the studio keeps a share for fabric and rent.\n\n“My children wear uniforms I made,” says one member. “So do their friends.”",
    teller: ["Grace", "Liligeto (sample)"],
    photo: { file: "jobs-sewing.webp", alt: "Hands guiding fabric under a sewing machine needle", credit: "Sample stock photo, Unsplash (@worsham)", people: true, minor: false,
      subject: ["Grace", "Liligeto (sample)"] },
  },
  {
    key: "first-press", program: "coconut", days: 18,
    title: "The first press day",
    body: "On the co-op's first press day, the whole village came to watch. By evening there were twelve bottles of clear, golden oil on the table.\n\nThe co-op now presses twice a week. Each family brings its own coconuts and is paid for the oil its coconuts make, so nobody has to wait for the copra buyer's boat to earn something.\n\nThe next goal is a solar dryer, so the co-op can also sell coconut flour.",
    teller: ["Sam", "Gina (sample)"],
    photo: { file: "jobs-coconut.webp", alt: "A large pile of split coconut halves drying on concrete", credit: "Sample stock photo, Unsplash (@dariah)", people: false },
  },
];

// ---------------------------------------------------------------------------------------------
// Yearly spending, USD. area: a pillar slug, or null for administration (shown as "Administration").
// FY2025 is a part year (the association was established in 2025).
// ---------------------------------------------------------------------------------------------
const SPENDING = [
  [2025, "School fees and uniforms", "education", 18400], [2025, "Reading materials and teacher training", "education", 9600],
  [2025, "Rainwater tanks and plumbing", "basic-needs", 24800], [2025, "Hygiene kits and sanitation", "basic-needs", 6200],
  [2025, "Business start-up grants", "jobs", 14500], [2025, "Skills training and mentoring", "jobs", 7300],
  [2025, "Staff and office", null, 8100], [2025, "Fundraising and donor reporting", null, 3100],
  [2026, "School fees and uniforms", "education", 26900], [2026, "Reading materials and teacher training", "education", 13800],
  [2026, "Rainwater tanks and plumbing", "basic-needs", 34600], [2026, "Hygiene kits and sanitation", "basic-needs", 9100],
  [2026, "Business start-up grants", "jobs", 22700], [2026, "Skills training and mentoring", "jobs", 12400],
  [2026, "Staff and office", null, 13200], [2026, "Fundraising and donor reporting", null, 5300],
];
const SPENDING_YEARS = [...new Set(SPENDING.map((r) => r[0]))];

// ---------------------------------------------------------------------------------------------
// Named contacts for the Contact page ("Talk to a person"): fictional staff rows (member_group
// 'staff', so they are not on the About page). Every email is name.sample@example.org, which can never
// receive mail and is how `remove` finds them; staff swap in real people in Records & lists.
// ---------------------------------------------------------------------------------------------
const CONTACT_EMAIL_LIKE = "%.sample@example.org";
const CONTACTS = [
  ["Mere", "Tapo", "Partnerships and Donor Relations", "Giving, foundations and corporate partnerships", "mere.tapo.sample@example.org"],
  ["Joseph", "Haga", "University Programs Coordinator", "University partnerships and student projects", "joseph.haga.sample@example.org"],
  ["Lydia", "Rapasia", "Field Programs and Volunteers", "Volunteering, mentoring and visiting a project", "lydia.rapasia.sample@example.org"],
  ["Samuel", "Kiko", "Business Development Lead", "Our businesses, buying their products and business mentoring", "samuel.kiko.sample@example.org"],
].map(([first_name, last_name, role_title, contact_topics, public_email], i) => ({
  first_name, last_name, role_title, contact_topics, public_email, member_group: "staff", is_public_contact: true, sort_order: 200 + i,
  bio: "Fictional sample contact for the presentation.",
}));
const sampleContacts = (db) => db("team_member").whereRaw("public_email LIKE ?", [CONTACT_EMAIL_LIKE]);

const pad = (n) => String(n).padStart(12, "0");
const sampleUuid = (i) => `${UUID_PREFIX}${pad(i + 1)}`;
const count = async (q) => Number((await q.count({ n: "*" }).first()).n);
const ownProgramNames = () => [...BUSINESSES.map((b) => b.name), ...Object.values(FALLBACK_PROJECTS).map((p) => p.name)];

const samplePrograms = (db) => db("program").whereIn("program_name", ownProgramNames()).whereRaw("description LIKE ?", ["[Sample]%"]);
const sampleEntries = (db) => db("field_entry").whereRaw("client_uuid::text LIKE ?", [UUID_LIKE]);
const sampleStories = (db) => db("story").whereIn("story_title", STORIES.map((s) => s.title))
  .whereIn("entry_id", sampleEntries(db).select("entry_id"));
const samplePhotos = (db) => db("photo").whereRaw("photo_uuid LIKE ?", [`${PHOTO_PREFIX}%`]);
const sampleSpending = (db) => db("spending as s").leftJoin("pillar as p", "p.pillar_id", "s.pillar_id")
  .where((q) => {
    for (const [year, category, area, amount] of SPENDING) {
      q.orWhere((w) => {
        w.where({ "s.fiscal_year": year, "s.category": category, "s.amount_usd": amount });
        if (area) w.where("p.slug", area); else w.whereNull("s.pillar_id");
      });
    }
  });

async function countSample(db) {
  return {
    businesses: await count(samplePrograms(db).where("program_type", "business")),
    projects: await count(samplePrograms(db).where("program_type", "project")),
    entries: await count(sampleEntries(db)),
    stories: await count(sampleStories(db)),
    photos: await count(samplePhotos(db)),
    spendingRows: await count(sampleSpending(db)),
    contacts: await count(sampleContacts(db)),
    profiles: (await sampleProfiles.countSample(db)).profiles,
  };
}

function need(value, what) {
  if (value === undefined || value === null) throw new Error(`Missing lookup value: ${what}. Has db/seed.sql been applied?`);
  return value;
}

// `storage` is the photo storage (src/services/photoStorage.js); `photoDir` holds the stock photos.
async function load(db, { storage, photoDir = PHOTO_DIR, now = Date.now() } = {}) {
  if (!storage) throw new Error("load needs the photo storage");
  const result = await db.transaction(async (trx) => {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtext('srca.presentation_sample'))");
    if (await count(samplePrograms(trx)) || await count(sampleEntries(trx)) || await count(samplePhotos(trx))) {
      throw new Error("The presentation sample is already loaded. Run `remove` first to reload it.");
    }
    const realSpending = await count(trx("spending").whereIn("fiscal_year", SPENDING_YEARS));
    if (realSpending) throw new Error(`Spending rows already exist for ${SPENDING_YEARS.join(" or ")}. Not adding invented figures next to them.`);

    const map = async (table, key, id) => Object.fromEntries((await trx(table).select(key, id)).map((r) => [r[key], r[id]]));
    const L = {
      pillar: await map("pillar", "slug", "pillar_id"),
      province: await map("province", "province_name", "province_id"),
      entryType: await map("entry_type", "type_name", "entry_type_id"),
      review: await map("review_status", "status_name", "review_status_id"),
      metric: await map("metric_type", "metric_name", "metric_type_id"),
    };
    const staffOf = (roles) => trx("staff_user as u").join("role as r", "r.role_id", "u.role_id")
      .where("u.is_active", true).whereIn("r.role_name", roles).orderBy("u.user_id").pluck("u.user_id");
    const reviewers = await staffOf(["admin", "editor"]);
    if (!reviewers.length) throw new Error("No active admin/editor staff found. Entries, stories and consents need a staff user, and this script never creates staff accounts.");
    const fieldStaff = await staffOf(["field"]);
    const recorder = (fieldStaff.length ? fieldStaff : reviewers)[0];
    const reviewer = reviewers[0];
    const approved = need(L.review.Approved, "review_status Approved");

    // 1. Hide other sample/demo businesses so only this branded set shows (undone by `remove`).
    const hidden = await trx("program")
      .where({ program_type: "business", is_published: true })
      .where((q) => q.whereRaw("description LIKE ?", ["[Sample]%"]).orWhereRaw("description LIKE ?", ["[Demo]%"]))
      .pluck("program_id");
    if (hidden.length) await trx("program").whereIn("program_id", hidden).update({ is_published: false });

    // 2. Businesses and their approved monthly reports.
    const programIds = {};
    let entryNo = 0;
    const addEntry = async (programId, type, date, extra = {}) => {
      const device = new Date(date);
      const [row] = await trx("field_entry").insert({
        client_uuid: sampleUuid(entryNo++), program_id: programId,
        entry_type_id: need(L.entryType[type], `entry_type ${type}`),
        entry_date: device.toISOString().slice(0, 10),
        location_source: "program", gps_error: "unavailable", // sample entries use the program's location
        note: `Sample entry: ${extra.note || type}`,
        recorded_by_user_id: recorder, review_status_id: approved, reviewed_by_user_id: reviewer,
        reviewed_at: new Date(Math.min(now - 3600 * 1000, device.getTime() + 2 * DAY)),
        device_created_at: device, synced_at: new Date(Math.min(now - 3600 * 1000, device.getTime() + 4 * 3600 * 1000)),
      }).returning("entry_id");
      return row.entry_id;
    };

    for (const b of BUSINESSES) {
      const [row] = await trx("program").insert({
        program_name: b.name, program_type: "business", pillar_id: need(L.pillar.jobs, "pillar jobs"), description: DESC_PREFIX + b.desc,
        province_id: need(L.province[b.province], `province ${b.province}`), location_name: b.place,
        latitude: b.lat, longitude: b.lon, start_date: b.start, program_status: "active", monthly_cost_target: b.cost, is_published: true,
      }).returning("program_id");
      programIds[b.key] = row.program_id;
      for (const [monthsAgo, employees, hours, revenue, costs] of b.reports) {
        const d = new Date(now); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - monthsAgo + 1); d.setUTCDate(0); // last day of that month
        const entryId = await addEntry(row.program_id, "Business metrics", d, { note: "month-end figures" });
        for (const [name, value] of Object.entries({ employees, hours_worked: hours, monthly_revenue: revenue, monthly_costs: costs })) {
          await trx("entry_metric").insert({ entry_id: entryId, metric_type_id: need(L.metric[name], `metric_type ${name}`), metric_value: value });
        }
      }
    }

    // 3. A published project per pillar for the education and basic-needs stories.
    for (const slug of ["education", "basic-needs"]) {
      const existing = await trx("program").where({ pillar_id: L.pillar[slug], program_type: "project", is_published: true })
        .orderBy("program_id").first("program_id");
      if (existing) { programIds[slug] = existing.program_id; continue; }
      const p = FALLBACK_PROJECTS[slug];
      const [row] = await trx("program").insert({
        program_name: p.name, program_type: "project", pillar_id: L.pillar[slug], description: DESC_PREFIX + p.desc,
        province_id: need(L.province[p.province], `province ${p.province}`), location_name: p.place,
        latitude: p.lat, longitude: p.lon, start_date: p.start, program_status: "active", is_published: true,
      }).returning("program_id");
      programIds[slug] = row.program_id;
    }

    // 4. Stories: an approved "Story" entry, the photo on that entry, consents, then the published story.
    const addConsent = async ([first, last, opts = {}], when) => {
      const [row] = await trx("consent").insert({
        person_first: first, person_last: last, consented_at: when, consent_method: "signed paper", recorded_by_user_id: recorder,
        is_minor: Boolean(opts.guardian),
        guardian_first: opts.guardian ? opts.guardian[0] : null, guardian_last: opts.guardian ? opts.guardian[1] : null,
        guardian_relationship: opts.guardian ? opts.guardian[2] : null,
      }).returning("consent_id");
      return row.consent_id;
    };
    const uploads = [];
    let photos = 0;
    for (const [i, st] of STORIES.entries()) {
      const date = new Date(now - st.days * DAY);
      const entryId = await addEntry(programIds[st.program], "Story", date, { note: st.title });
      const tellerConsent = await addConsent(st.teller, date);
      const [story] = await trx("story").insert({
        // pillar_id (12-04, migration 004): the stories page the story shows on. Business stories are Jobs.
        story_title: st.title, body: st.body, program_id: programIds[st.program], pillar_id: L.pillar[st.program] ?? L.pillar.jobs, entry_id: entryId,
        status: "published", published_by_user_id: reviewer, published_at: new Date(date.getTime() + 3 * DAY),
      }).returning("story_id");
      await trx("story_consent").insert({ story_id: story.story_id, consent_id: tellerConsent });

      const file = path.join(photoDir, st.photo.file);
      if (!fs.existsSync(file)) { console.warn(`  (no photo file ${st.photo.file}; story "${st.title}" will show without a photo)`); continue; }
      const body = fs.readFileSync(file);
      const { width, height } = webpSize(body);
      const uuid = `${PHOTO_PREFIX}${String(i + 1).padStart(2, "0")}`;
      const key = `sample/${uuid}.webp`;
      const [photo] = await trx("photo").insert({
        file_path: key, entry_id: entryId, photo_uuid: uuid, bytes: body.length, width_px: width, height_px: height,
        alt_text: st.photo.alt, caption: st.photo.credit, shows_people: st.photo.people, shows_minor: Boolean(st.photo.minor),
        upload_status: "uploaded", taken_at: date,
      }).returning("photo_id");
      if (st.photo.people) {
        const [first, last, opts] = st.photo.subject;
        const same = first === st.teller[0] && last === st.teller[1] && !opts;
        await trx("photo_consent").insert({ photo_id: photo.photo_id, consent_id: same ? tellerConsent : await addConsent(st.photo.subject, date) });
      }
      uploads.push({ key, body });
      photos++;
    }

    // 5. Yearly spending.
    await trx("spending").insert(SPENDING.map(([year, category, area, amount]) => ({
      fiscal_year: year, category, pillar_id: area ? need(L.pillar[area], `pillar ${area}`) : null, amount_usd: amount,
    })));

    // 6. Named contacts for the Contact page (skipped if they are already there).
    const contactsAdded = (await count(sampleContacts(trx))) ? 0 : (await trx("team_member").insert(CONTACTS), CONTACTS.length);

    // Upload the photo files last, still inside the transaction: if storage fails, nothing is saved.
    for (const u of uploads) await storage.put({ key: u.key, body: u.body, contentType: "image/webp" });

    await audit(trx, { userId: null, action: "create", tableName: "program", details: {
      event: "presentation_sample_load", businesses: BUSINESSES.length, stories: STORIES.length, photos, spendingRows: SPENDING.length, contacts: contactsAdded, hiddenProgramIds: hidden,
    } });
    return { businesses: BUSINESSES.length, stories: STORIES.length, photos, spendingRows: SPENDING.length, contacts: contactsAdded, hiddenBusinesses: hidden.length };
  });

  // The fictional About-page profiles live in their own script; add them if they are missing.
  const profiles = (await sampleProfiles.countSample(db)).profiles ? 0 : (await sampleProfiles.load(db)).profiles;
  return { ...result, profilesAdded: profiles };
}

async function remove(db) {
  return db.transaction(async (trx) => {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtext('srca.presentation_sample'))");
    const del = (table, col, ids) => (ids.length ? trx(table).whereIn(col, ids).del() : 0);
    const entryIds = await sampleEntries(trx).pluck("entry_id");
    const storyIds = await sampleStories(trx).pluck("story_id");
    const photoIds = await samplePhotos(trx).pluck("photo_id");
    const consentIds = [...new Set([
      ...(storyIds.length ? await trx("story_consent").whereIn("story_id", storyIds).pluck("consent_id") : []),
      ...(photoIds.length ? await trx("photo_consent").whereIn("photo_id", photoIds).pluck("consent_id") : []),
    ])];
    const sampleConsentIds = consentIds.length
      ? await trx("consent").whereIn("consent_id", consentIds).whereRaw("person_last LIKE ?", ["%(sample)"]).pluck("consent_id") : [];

    await del("content_version", "story_id", storyIds);
    const stories = await del("story", "story_id", storyIds); // story_consent cascades
    await del("photo_consent", "photo_id", photoIds);
    const photos = await del("photo", "photo_id", photoIds);
    // Consents still used by something real stay (and are reported).
    const removableConsents = [];
    for (const id of sampleConsentIds) {
      const used = await count(trx("story_consent").where({ consent_id: id })) + await count(trx("photo_consent").where({ consent_id: id }));
      if (!used) removableConsents.push(id);
    }
    const consents = await del("consent", "consent_id", removableConsents);
    await del("donor_update_source", "entry_id", entryIds);
    await del("entry_version", "entry_id", entryIds);
    if (entryIds.length) await trx("story").whereIn("entry_id", entryIds).update({ entry_id: null });
    const otherPhotos = entryIds.length ? await trx("photo").whereIn("entry_id", entryIds).pluck("photo_id") : [];
    await del("photo_consent", "photo_id", otherPhotos);
    await del("photo", "photo_id", otherPhotos);
    const entries = await del("field_entry", "entry_id", entryIds); // entry_metric cascades

    const programIds = await samplePrograms(trx).pluck("program_id");
    const removable = [];
    for (const id of programIds) {
      if (!(await count(trx("field_entry").where({ program_id: id }))) && !(await count(trx("story").where({ program_id: id })))) removable.push(id);
    }
    await del("content_version", "program_id", removable);
    const programs = await del("program", "program_id", removable);

    const spendingIds = await sampleSpending(trx).pluck("s.spending_id");
    const spendingRows = await del("spending", "spending_id", spendingIds);

    const contacts = await sampleContacts(trx).del();

    // Publish again the businesses that `load` hid.
    const latest = await trx("audit_log")
      .whereRaw("details->>'event' IN (?, ?)", ["presentation_sample_load", "presentation_sample_remove"])
      .orderBy("audit_id", "desc").first("details");
    const activeLoad = latest?.details?.event === "presentation_sample_load";
    const hidden = activeLoad ? latest.details.hiddenProgramIds || [] : [];
    const republished = hidden.length ? await trx("program").whereIn("program_id", hidden).update({ is_published: true }) : 0;

    if (activeLoad || stories || photos || entries || programs || spendingRows || contacts) {
      await audit(trx, { userId: null, action: "delete", tableName: "program", details: { event: "presentation_sample_remove", stories, photos, entries, programs, spendingRows, contacts, republished } });
    }
    return { programs, entries, stories, photos, consents, spendingRows, contacts, republishedBusinesses: republished, keptPrograms: programIds.length - removable.length };
  });
}

// Width and height of a WebP file (VP8, VP8L or VP8X), read from its header.
function webpSize(buf) {
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP") throw new Error("Not a WebP file");
  const chunk = buf.toString("ascii", 12, 16);
  if (chunk === "VP8X") return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
  if (chunk === "VP8L") {
    const b = buf.readUInt32LE(21);
    return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8 ") return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  throw new Error("Unknown WebP format");
}

async function main() {
  const cmd = process.argv[2];
  if (!["load", "remove", "status"].includes(cmd)) {
    console.error("Usage: node scripts/presentation-sample.js load | remove | status");
    process.exit(2);
  }
  const env = process.env;
  const config = loadConfig({ ...env, SESSION_SECRET: env.SESSION_SECRET || "x".repeat(32) });
  const db = createDb(config);
  try {
    console.log(`Database: ${config.db.host} / ${config.db.database} as ${config.db.user}`);
    const result = cmd === "load" ? await load(db, { storage: createPhotoStorage(config) })
      : cmd === "remove" ? await remove(db) : await countSample(db);
    console.log(`${cmd}:`, result);
    if (cmd === "remove") console.log("Note: uploaded sample photo files stay in storage (they are no longer served). The About-page profiles are removed with scripts/sample-profiles.js.");
  } catch (err) {
    console.error(`Failed: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await db.destroy();
  }
}

if (require.main === module) main();

module.exports = { load, remove, countSample, BUSINESSES, STORIES, SPENDING, CONTACTS, UUID_PREFIX, PHOTO_PREFIX, webpSize };
