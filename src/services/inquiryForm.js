// Inquiry form settings are versioned with the inquiry page. Answers store a snapshot of the
// question label, so editing or removing a question does not change past submissions.
"use strict";

const FORM_KEY = "inquire.form.configuration";
const CUSTOM_KEY = /^inquire\.forms\.([a-z0-9]+(?:-[a-z0-9]+)*)$/;
const FORM_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const newFormSlug = (title) => title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 64).replace(/^-+|-+$/g, "");
const formKey = (slug) => !slug ? FORM_KEY : slug.length <= 64 && FORM_SLUG.test(slug) ? `inquire.forms.${slug}` : null;
const formPath = (slug) => slug ? `/inquire/forms/${slug}` : "/inquire";
const slugFromPath = (path) => /^\/inquire\/forms\/([^/]+)\/?$/.exec(path)?.[1] || "";
const isFormKey = (key) => key === FORM_KEY || CUSTOM_KEY.test(key);
const MAX_QUESTIONS = 12;
const LABEL_LIMIT = 120;
const OPTIONAL = {
  phone: "Phone",
  state_region: "State or region",
  giving_range: "Giving range",
  newsletter: "News and updates opt-in",
};
const PROMPTS = {
  inquiry_type: "Which best describes you?",
  first_name: "First name",
  last_name: "Last name",
  email: "Email",
  phone: OPTIONAL.phone,
  organization: "Organization",
  job_title: "Your role",
  country: "Country",
  state_region: OPTIONAL.state_region,
  pillar: "Which areas interest you?",
  support: "How would you like to help?",
  giving_range: OPTIONAL.giving_range,
  university_program: "University program or department",
  message: "Message",
};
const TYPES = { text: "Short text", textarea: "Long text", yes_no: "Yes or no" };
const questionName = (id) => `question_${id}`;
const answerLimit = (type) => type === "textarea" ? 500 : 200;

function readInquiryForm(value) {
  let saved;
  try {
    if (typeof value === "string") saved = JSON.parse(value);
  } catch {
    saved = null;
  }
  const labels = Object.fromEntries(Object.keys(PROMPTS)
    .filter((key) => typeof saved?.labels?.[key] === "string" && saved.labels[key].trim())
    .map((key) => [key, saved.labels[key].trim().slice(0, LABEL_LIMIT)]));
  const hidden = Object.keys(OPTIONAL).filter((key) => Array.isArray(saved?.hidden) && saved.hidden.includes(key));
  const ids = new Set();
  const questions = Array.isArray(saved?.questions) ? saved.questions.filter((q) => {
    if (!q || typeof q.id !== "string" || !/^[0-9a-f]{12}$/.test(q.id) || !Object.hasOwn(TYPES, q.type) ||
        typeof q.label !== "string" || !q.label.trim() || ids.has(q.id)) return false;
    ids.add(q.id);
    return true;
  }).slice(0, MAX_QUESTIONS).map((q) => ({ id: q.id, type: q.type, label: q.label.trim().slice(0, LABEL_LIMIT), required: q.required === true })) : [];
  const title = typeof saved?.title === "string" ? saved.title.trim().slice(0, LABEL_LIMIT) : "";
  return { title, labels, hidden, questions };
}

async function liveInquiryForm(db, slug = "") {
  const key = formKey(slug);
  if (!key) return readInquiryForm();
  const row = await db("page").where({ slug: "site-inquire", status: "published" }).first("body");
  try {
    return readInquiryForm(JSON.parse(row?.body ?? "{}")[key]);
  } catch {
    return readInquiryForm();
  }
}

function readCustomAnswers(form, body) {
  const values = {};
  const answers = [];
  const errors = {};
  for (const q of form.questions) {
    const name = questionName(q.id);
    const value = typeof body[name] === "string" ? body[name].trim() : "";
    values[name] = value;
    if (!value && q.required) errors[name] = "Please answer this question.";
    else if (value && q.type === "yes_no" && value !== "Yes" && value !== "No") errors[name] = "Please choose Yes or No.";
    else if (value.length > answerLimit(q.type)) errors[name] = `Please use ${answerLimit(q.type)} characters or fewer.`;
    else if (value) answers.push({ questionId: q.id, label: q.label, answer: value });
  }
  return { values, answers, errors };
}

function inquiryFormView(form = readInquiryForm()) {
  return { ...form, questions: form.questions.map((q) => ({ ...q, name: questionName(q.id), maxLength: answerLimit(q.type) })) };
}

function listInquiryForms(draft, live) {
  const entries = [{ slug: "", title: "Inquiry and Contact", path: "/inquire", live: true,
    draft: draft[FORM_KEY] !== live[FORM_KEY] }];
  for (const key of Object.keys(draft).sort()) {
    const slug = CUSTOM_KEY.exec(key)?.[1];
    if (!slug) continue;
    const form = readInquiryForm(draft[key]);
    if (!form.title) continue;
    entries.push({ slug, title: form.title, path: formPath(slug), live: Boolean(live[key]), draft: draft[key] !== live[key] });
  }
  return entries;
}

function describeInquiryForm(value) {
  const form = readInquiryForm(value);
  return [
    ...(form.title ? [`Form title: ${form.title}`] : []),
    ...form.hidden.map((key) => `Hidden: ${OPTIONAL[key]}`),
    ...Object.entries(form.labels).map(([key, label]) => `${PROMPTS[key]} → ${label}`),
    ...form.questions.map((q) => `${q.label} (${TYPES[q.type]}, ${q.required ? "required" : "optional"})`),
  ];
}

module.exports = { FORM_KEY, MAX_QUESTIONS, LABEL_LIMIT, OPTIONAL, PROMPTS, TYPES, questionName, answerLimit,
  readInquiryForm, liveInquiryForm, readCustomAnswers, describeInquiryForm, inquiryFormView,
  newFormSlug, formKey, formPath, slugFromPath, isFormKey, listInquiryForms };
