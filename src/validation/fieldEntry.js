// Server-side validation of a field entry sent by the phone. The phone checks the same rules, but
// the server never trusts it: every rule here is enforced again. Nothing is "fixed" silently, a bad
// entry gets a list of {field, message} problems (HTTP 422) and stays on the phone for the worker.
"use strict";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const GPS_ERRORS = ["permission_denied", "unavailable", "timeout", "unsupported"];
const CONSENT_METHODS = ["verbal", "signed paper", "in-app"];
const PHOTO_MIMES = ["image/webp", "image/jpeg"];
const MAX_PHOTOS = 5;
const MAX_PHOTO_BYTES = 3 * 1024 * 1024; // ~3 MB: a 2560 px WebP is 300-500 KB, so this is generous
const MAX_GPS_ACCURACY_M = 100; // brief rule, also a CHECK constraint in the database
const MAX_METRIC = 9999999999.99; // numeric(12,2)

// Which metrics make sense for which entry type (by name, so ids can differ between databases).
// A type that is not listed accepts any metric. Types with a list need at least one value.
const ENTRY_TYPE_METRICS = {
  Visit: [],
  "People served": ["people_served"],
  "Business metrics": ["employees", "hours_worked", "monthly_revenue", "monthly_costs"],
  Story: [],
};

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isInt = (v) => Number.isInteger(v);
const text = (v, max) => (typeof v === "string" ? v.trim().slice(0, max + 1) : "");
const validIso = (v) => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));

// The Solomon Islands are UTC+11 and the server runs on UTC. Allowing "today" up to UTC+14 means a
// worker's correct local date is never called "the future" just because of the time zone gap.
function latestAllowedDate(nowMs) {
  return new Date(nowMs + 14 * 3600 * 1000).toISOString().slice(0, 10);
}

function validDate(s) {
  if (typeof s !== "string" || !DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// lookups: { programIds:Set, entryTypes:Map(id -> {name}), metricTypes:Map(id -> {name}) }
function validateEntry(body, lookups, nowMs = Date.now()) {
  const errors = [];
  const bad = (field, message) => errors.push({ field, message });
  if (!isObj(body)) return { valid: false, errors: [{ field: "body", message: "Send the entry as JSON." }] };

  const v = {};

  if (typeof body.client_uuid === "string" && UUID_RE.test(body.client_uuid)) v.client_uuid = body.client_uuid.toLowerCase();
  else bad("client_uuid", "client_uuid must be a UUID.");

  if (isInt(body.program_id) && lookups.programIds.has(body.program_id)) v.program_id = body.program_id;
  else bad("program_id", "Choose a project or business.");

  const entryType = isInt(body.entry_type_id) ? lookups.entryTypes.get(body.entry_type_id) : null;
  if (entryType) v.entry_type_id = body.entry_type_id;
  else bad("entry_type_id", "Choose what kind of entry this is.");

  if (!validDate(body.entry_date)) bad("entry_date", "Enter a real date.");
  else if (body.entry_date < "2020-01-01") bad("entry_date", "That date is too long ago.");
  else if (body.entry_date > latestAllowedDate(nowMs)) bad("entry_date", "The date cannot be in the future.");
  else v.entry_date = body.entry_date;

  if (validIso(body.device_created_at)) {
    // A phone with a wrong clock must not lose its entry, so a future time is clamped, not rejected.
    v.device_created_at = new Date(Math.min(Date.parse(body.device_created_at), nowMs));
  } else bad("device_created_at", "device_created_at must be a date and time.");

  // ---- metrics and note ----
  v.metrics = checkMetrics(body.metrics, entryType ? entryType.name : null, lookups, bad);
  v.note = checkNote(body.note, bad);

  // ---- location: GPS only if accurate enough, otherwise the program's place plus the reason ----
  const loc = body.location;
  if (!isObj(loc)) bad("location", "location is required.");
  else if (loc.source === "gps") {
    const okLat = typeof loc.latitude === "number" && loc.latitude >= -90 && loc.latitude <= 90;
    const okLon = typeof loc.longitude === "number" && loc.longitude >= -180 && loc.longitude <= 180;
    if (!okLat || !okLon) bad("location", "The GPS position is not valid.");
    else if (typeof loc.accuracy_m !== "number" || !Number.isFinite(loc.accuracy_m) || loc.accuracy_m < 0) bad("location", "The GPS accuracy is not valid.");
    else if (loc.accuracy_m > MAX_GPS_ACCURACY_M) bad("location", `GPS must be accurate to ${MAX_GPS_ACCURACY_M} m or better; use the project's place instead.`);
    else if (!validIso(loc.captured_at)) bad("location", "The GPS time is not valid.");
    else {
      v.location = {
        location_source: "gps", gps_error: null,
        latitude: Math.round(loc.latitude * 1e6) / 1e6, longitude: Math.round(loc.longitude * 1e6) / 1e6,
        gps_accuracy_m: Math.round(loc.accuracy_m * 10) / 10, gps_captured_at: new Date(Math.min(Date.parse(loc.captured_at), nowMs)),
      };
    }
  } else if (loc.source === "program") {
    if (!GPS_ERRORS.includes(loc.gps_error)) bad("location", `Say why there is no GPS: ${GPS_ERRORS.join(", ")}.`);
    else v.location = { location_source: "program", gps_error: loc.gps_error, latitude: null, longitude: null, gps_accuracy_m: null, gps_captured_at: null };
  } else bad("location", "location.source must be gps or program.");

  // ---- photos and consent ----
  v.photos = [];
  if (body.photos === undefined) body.photos = [];
  if (!Array.isArray(body.photos) || body.photos.length > MAX_PHOTOS) bad("photos", `An entry can have ${MAX_PHOTOS} photos at most.`);
  else {
    const seen = new Set();
    body.photos.forEach((p, i) => {
      const photo = validatePhoto(p, i, seen, bad, nowMs);
      if (photo) v.photos.push(photo);
    });
  }

  if (body.base_version !== undefined && body.base_version !== null) {
    if (isInt(body.base_version) && body.base_version >= 1) v.base_version = body.base_version;
    else bad("base_version", "base_version must be a whole number.");
  }

  return errors.length ? { valid: false, errors } : { valid: true, value: v };
}

// Numbers for an entry of type `typeName` (null = type unknown: no per-type rule). Shared by a new
// entry and a resent one, so both follow exactly the same rules.
function checkMetrics(list, typeName, lookups, bad) {
  const out = [];
  if (list === undefined) list = [];
  if (!Array.isArray(list) || list.length > 20) { bad("metrics", "metrics must be a list."); return out; }
  const seen = new Set();
  const allowedNames = typeName ? ENTRY_TYPE_METRICS[typeName] : undefined;
  let failed = false;
  list.forEach((m, i) => {
    const f = `metrics[${i}]`;
    const fail = (msg) => { failed = true; bad(f, msg); };
    const type = isObj(m) && isInt(m.metric_type_id) ? lookups.metricTypes.get(m.metric_type_id) : null;
    if (!type) return fail("Unknown number type.");
    if (seen.has(m.metric_type_id)) return fail("The same number was sent twice.");
    seen.add(m.metric_type_id);
    if (allowedNames && !allowedNames.includes(type.name)) return fail(`${type.name} does not belong to this kind of entry.`);
    if (typeof m.value !== "number" || !Number.isFinite(m.value) || m.value < 0) return fail("Numbers must be 0 or more.");
    if (m.value > MAX_METRIC) return fail("That number is too big.");
    out.push({ metric_type_id: m.metric_type_id, metric_value: Math.round(m.value * 100) / 100 });
  });
  if (allowedNames && allowedNames.length && !out.length && !failed) bad("metrics", "Add at least one number for this kind of entry.");
  return out;
}

function checkNote(note, bad) {
  if (note === undefined || note === null || note === "") return null;
  if (typeof note !== "string" || note.trim().length > 2000) { bad("note", "The note is too long (2000 letters at most)."); return null; }
  return note.trim() || null;
}

// A field worker's fix for an entry the office marked "Needs update". The kind of entry and the
// place stay as they were; the worker may change the project, date, numbers and note, and add
// photos (up to MAX_PHOTOS in total). `entry` = { type_name, photo_count } from the database.
function validateResubmit(body, lookups, entry, nowMs = Date.now()) {
  const errors = [];
  const bad = (field, message) => errors.push({ field, message });
  if (!isObj(body)) return { valid: false, errors: [{ field: "body", message: "Send the fix as JSON." }] };
  const v = {};

  if (typeof body.resubmit_id === "string" && UUID_RE.test(body.resubmit_id)) v.resubmit_id = body.resubmit_id.toLowerCase();
  else bad("resubmit_id", "resubmit_id must be a UUID.");
  if (isInt(body.base_version) && body.base_version >= 1) v.base_version = body.base_version;
  else bad("base_version", "base_version must be a whole number.");

  if (isInt(body.program_id) && lookups.programIds.has(body.program_id)) v.program_id = body.program_id;
  else bad("program_id", "Choose a project or business.");

  if (!validDate(body.entry_date)) bad("entry_date", "Enter a real date.");
  else if (body.entry_date < "2020-01-01") bad("entry_date", "That date is too long ago.");
  else if (body.entry_date > latestAllowedDate(nowMs)) bad("entry_date", "The date cannot be in the future.");
  else v.entry_date = body.entry_date;

  v.metrics = checkMetrics(body.metrics, entry.type_name, lookups, bad);
  v.note = checkNote(body.note, bad);

  v.photos = [];
  const room = Math.max(0, MAX_PHOTOS - (entry.photo_count || 0));
  if (body.photos === undefined) body.photos = [];
  if (!Array.isArray(body.photos) || body.photos.length > room) bad("photos", `An entry can have ${MAX_PHOTOS} photos at most (${room} more for this one).`);
  else {
    const seen = new Set();
    body.photos.forEach((p, i) => {
      const photo = validatePhoto(p, i, seen, bad, nowMs);
      if (photo) v.photos.push(photo);
    });
  }
  return errors.length ? { valid: false, errors } : { valid: true, value: v };
}

function validatePhoto(p, i, seen, bad, nowMs) {
  const f = `photos[${i}]`;
  if (!isObj(p)) { bad(f, "Photo details are missing."); return null; }
  let ok = true;
  const fail = (field, msg) => { ok = false; bad(`${f}.${field}`, msg); };

  if (typeof p.photo_uuid !== "string" || !UUID_RE.test(p.photo_uuid)) fail("photo_uuid", "photo_uuid must be a UUID.");
  else if (seen.has(p.photo_uuid.toLowerCase())) fail("photo_uuid", "The same photo was sent twice.");
  else seen.add(p.photo_uuid.toLowerCase());

  if (!PHOTO_MIMES.includes(p.mime)) fail("mime", "Photos must be WebP or JPEG.");
  if (!isInt(p.bytes) || p.bytes < 1 || p.bytes > MAX_PHOTO_BYTES) fail("bytes", "The photo is empty or too big (3 MB at most).");
  if (!isInt(p.width) || p.width < 1 || p.width > 10000 || !isInt(p.height) || p.height < 1 || p.height > 10000) fail("size", "The photo size is not valid.");
  if (!validIso(p.taken_at)) fail("taken_at", "taken_at must be a date and time.");

  // Fail closed: a photo is assumed to show people unless the phone says false.
  const showsPeople = p.shows_people === false ? false : true;
  const showsMinor = p.shows_minor === true;
  if (p.shows_people !== undefined && typeof p.shows_people !== "boolean") fail("shows_people", "shows_people must be true or false.");
  if (p.shows_minor !== undefined && typeof p.shows_minor !== "boolean") fail("shows_minor", "shows_minor must be true or false.");
  if (showsMinor && !showsPeople) fail("shows_minor", "A photo of a child shows people.");

  const alt = p.alt_text == null || p.alt_text === "" ? null : text(p.alt_text, 250);
  if (alt && alt.length > 250) fail("alt_text", "The photo description is too long.");

  const people = [];
  if (showsPeople) {
    if (!CONSENT_METHODS.includes(p.consent_method)) fail("consent_method", "Say how consent was given (verbal, signed paper or in-app).");
    if (!Array.isArray(p.people) || p.people.length < 1 || p.people.length > 30) fail("people", "A photo with people needs at least one person's consent.");
    else {
      p.people.forEach((c, j) => {
        const cf = `people[${j}]`;
        if (!isObj(c)) return fail(cf, "Person details are missing.");
        const first = text(c.first, 80), last = text(c.last, 80);
        if (!first || first.length > 80 || !last || last.length > 80) return fail(cf, "Enter the first and last name of each person.");
        const minor = c.is_minor === true;
        const person = { person_first: first, person_last: last, is_minor: minor, guardian_first: null, guardian_last: null, guardian_relationship: null };
        if (minor) {
          const gf = text(c.guardian_first, 80), gl = text(c.guardian_last, 80), gr = text(c.guardian_relationship, 50);
          if (!gf || gf.length > 80 || !gl || gl.length > 80 || !gr || gr.length > 50) return fail(cf, "A child needs a guardian's first and last name and relationship.");
          Object.assign(person, { guardian_first: gf, guardian_last: gl, guardian_relationship: gr });
        }
        person.consented_at = validIso(c.consented_at) ? new Date(Math.min(Date.parse(c.consented_at), nowMs)) : null;
        people.push(person);
      });
      if (showsMinor && !people.some((c) => c.is_minor)) fail("shows_minor", "A photo of a child needs the child's consent and guardian.");
    }
  } else if (Array.isArray(p.people) && p.people.length) fail("people", "A photo without people has no consent records.");

  if (!ok) return null;
  return {
    photo_uuid: p.photo_uuid.toLowerCase(), mime: p.mime, bytes: p.bytes, width_px: p.width, height_px: p.height,
    taken_at: new Date(Math.min(Date.parse(p.taken_at), nowMs)), shows_people: showsPeople,
    // Any minor among the people makes it a "minor" photo, even if the toggle was missed.
    shows_minor: showsPeople && (showsMinor || people.some((c) => c.is_minor)),
    alt_text: alt, consent_method: showsPeople ? p.consent_method : null, people,
  };
}

module.exports = { validateEntry, validateResubmit, validDate, latestAllowedDate, MAX_METRIC, UUID_RE, ENTRY_TYPE_METRICS, MAX_PHOTO_BYTES, MAX_PHOTOS, PHOTO_MIMES };
