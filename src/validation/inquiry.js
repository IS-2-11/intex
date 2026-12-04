// Server-side validation for the inquiry form (hand-written, no library: the rules are few and
// readable). The browser also has `required` attributes, but those can be bypassed, so every rule
// is enforced here again. Nothing in this file touches the database; the dropdown lists it checks
// against (`lookups`) are passed in.
"use strict";

const LIMITS = { name: 80, email: 254, phone: 30, org: 150, jobTitle: 100, region: 60, program: 150, message: 5000 };

// "Volunteer/mentor" -> "volunteer-mentor": used in links like /inquire?type=donor.
function typeSlug(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

// Short names used in links, mapped onto the slugs above.
const TYPE_ALIASES = { volunteer: "volunteer-mentor", mentor: "volunteer-mentor", donors: "donor", universities: "university", businesses: "business" };

function findTypeBySlug(types, wanted) {
  if (typeof wanted !== "string") return null;
  const slug = TYPE_ALIASES[wanted.toLowerCase()] || wanted.toLowerCase();
  return types.find((t) => typeSlug(t.name) === slug) || null;
}

// Single-line text: trim and drop control characters (they can break emails, logs and CSV exports).
function line(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
}

// Message: keep line breaks, drop other control characters.
function multiline(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
}

// A form field that can arrive once (string) or many times (array) becomes an array of strings.
function asList(value) {
  if (Array.isArray(value)) return value.filter((v) => typeof v === "string");
  return typeof value === "string" ? [value] : [];
}

function checked(value) {
  return value === "on" || value === "true" || value === "1" || value === "yes";
}

// Turns a list of submitted ids into numbers that exist in the lookup list (unknown ids are dropped,
// which also blocks forged values).
function pickIds(submitted, allowed) {
  const valid = new Set(allowed.map((a) => a.id));
  return [...new Set(asList(submitted).map(Number).filter((n) => Number.isInteger(n) && valid.has(n)))];
}

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/;
const PHONE_RE = /^[0-9+().\-\s]{5,30}$/;

function validateInquiry(body, lookups) {
  const b = body || {};
  const errors = {};
  const values = {
    inquiryTypeId: Number.isInteger(Number(b.inquiry_type)) ? Number(b.inquiry_type) : null,
    firstName: line(b.first_name),
    lastName: line(b.last_name),
    email: line(b.email).toLowerCase(), // stored lowercase (one contact per address, any capitalisation)
    phone: line(b.phone),
    individual: checked(b.individual),
    organization: line(b.organization),
    jobTitle: line(b.job_title),
    countryId: Number(b.country) || null,
    stateRegion: line(b.state_region),
    pillarIds: pickIds(b.pillar, lookups.pillars),
    supportTypeIds: pickIds(b.support, lookups.supportTypes),
    givingRangeId: Number(b.giving_range) || null,
    universityProgram: line(b.university_program),
    message: multiline(b.message),
    newsletter: checked(b.newsletter),
    consent: checked(b.consent),
  };

  const type = lookups.inquiryTypes.find((t) => t.id === values.inquiryTypeId);
  if (!type) errors.inquiry_type = "Please choose the option that best describes you.";
  const slug = type ? typeSlug(type.name) : "";

  if (!values.firstName) errors.first_name = "Please enter your first name.";
  else if (values.firstName.length > LIMITS.name) errors.first_name = `Please use ${LIMITS.name} characters or fewer.`;
  if (!values.lastName) errors.last_name = "Please enter your last name.";
  else if (values.lastName.length > LIMITS.name) errors.last_name = `Please use ${LIMITS.name} characters or fewer.`;

  if (!values.email) errors.email = "Please enter your email address.";
  else if (values.email.length > LIMITS.email || !EMAIL_RE.test(values.email)) errors.email = "Please enter a valid email address, like name@example.com.";

  if (values.phone && !PHONE_RE.test(values.phone)) errors.phone = "Please use digits, spaces, + and - only (or leave it blank).";

  // Organization and role are required unless the person writes as an individual. Universities and
  // businesses are organizations by definition, so "individual" is not allowed for them.
  const orgRequiredAlways = slug === "university" || slug === "business";
  if (values.individual && orgRequiredAlways) errors.individual = "Universities and businesses need an organization name.";
  const needsOrg = orgRequiredAlways || !values.individual;
  if (needsOrg) {
    if (!values.organization) errors.organization = slug === "university" ? "Please enter your university's name." : "Please enter your organization's name, or tick the individual box.";
    if (!values.jobTitle) errors.job_title = "Please enter your role or job title, or tick the individual box.";
  }
  if (values.organization.length > LIMITS.org) errors.organization = `Please use ${LIMITS.org} characters or fewer.`;
  if (values.jobTitle.length > LIMITS.jobTitle) errors.job_title = `Please use ${LIMITS.jobTitle} characters or fewer.`;

  if (!lookups.countries.some((c) => c.id === values.countryId)) errors.country = "Please choose your country.";
  if (values.stateRegion.length > LIMITS.region) errors.state_region = `Please use ${LIMITS.region} characters or fewer.`;

  if (!values.pillarIds.length) errors.pillar = "Please choose at least one area you are interested in.";
  if (!values.supportTypeIds.length) errors.support = "Please choose at least one way you would like to help.";

  // Fields that only make sense for some inquiry types. If a hidden field still arrives for another
  // type we ignore it (store nothing) rather than scold the visitor about a field they can't see.
  if (slug !== "donor" && slug !== "funder") values.givingRangeId = null;
  else if (values.givingRangeId && !lookups.givingRanges.some((g) => g.id === values.givingRangeId)) errors.giving_range = "Please choose one of the giving ranges, or leave it blank.";
  if (slug !== "university") values.universityProgram = "";
  else if (!values.universityProgram) errors.university_program = "Please tell us which program or department you are in.";
  else if (values.universityProgram.length > LIMITS.program) errors.university_program = `Please use ${LIMITS.program} characters or fewer.`;

  if (!values.message) errors.message = "Please write a short message.";
  else if (values.message.length > LIMITS.message) errors.message = `Please keep your message under ${LIMITS.message} characters (it is ${values.message.length}).`;

  if (!values.consent) errors.consent = "We can only save your inquiry if you agree that we may contact you.";

  return { values, errors, type, slug, valid: Object.keys(errors).length === 0 };
}

// Where did the visitor come from? Only a plain site path is kept (no query string, no other
// website), so nothing personal or unexpected ends up in the database.
function cleanSourcePage(candidate, host) {
  if (typeof candidate !== "string" || !candidate) return null;
  let path = candidate.trim();
  // Referer headers are full URLs; accept them only when they point at this site.
  if (/^https?:\/\//i.test(path)) {
    try {
      const u = new URL(path);
      if (u.host !== host) return null;
      path = u.pathname;
    } catch {
      return null;
    }
  }
  path = path.split(/[?#]/)[0];
  // "//host" would look like a link to another site, so it is refused too.
  if (!/^\/[A-Za-z0-9\-._~/%]*$/.test(path) || path.startsWith("//") || path.length > 255) return null;
  return path;
}

// Cheap spam signals. A flagged inquiry is still saved (is_spam = true) so staff can review it.
function looksLikeSpam({ honeypot, fillMs, message, minFillMs }) {
  if (typeof honeypot === "string" && honeypot.trim() !== "") return true; // bots fill hidden fields
  if (fillMs < minFillMs) return true; // humans need more than a few seconds to fill this form
  const links = (message.match(/https?:\/\/|www\./gi) || []).length;
  return links >= 3;
}

module.exports = { validateInquiry, cleanSourcePage, looksLikeSpam, findTypeBySlug, typeSlug, LIMITS };
