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
// "choice" (added 12-04) lets staff list their own answers, shown as a drop-down. Options are stored
// with the question, so the public form and the server-side check always use the same list.
const TYPES = { text: "Short text", textarea: "Long text", yes_no: "Yes or no", choice: "Choice (pick one)" };
const MAX_OPTIONS = 10;
const OPTION_LIMIT = 80;
// Staff type one option per line. Blank lines and repeats are dropped; a choice needs at least two.
const readOptions = (value) => [...new Set([].concat(value ?? []).join("\n").split(/\r?\n/)
  .map((line) => String(line).trim().slice(0, OPTION_LIMIT)).filter(Boolean))].slice(0, MAX_OPTIONS);
const FIELD_WIDTHS = { full: "Full row", half: "Half row", third: "One third", "two-thirds": "Two thirds" };
const FORM_WIDTHS = { compact: "Compact", standard: "Standard", wide: "Wide" };
const TEXT_HEIGHTS = { compact: "Compact", standard: "Standard", tall: "Tall" };
const FIELD_ORDER = [
  "inquiry_type", "first_name", "last_name", "email", "phone", "individual", "organization", "job_title",
  "country", "state_region", "pillar", "support", "giving_range", "university_program", "message", "newsletter", "consent",
];
const validChoice = (choices, value) => typeof value === "string" && Object.hasOwn(choices, value);
const HALF_FIELDS = new Set(["first_name", "last_name", "email", "phone", "organization", "job_title", "country", "state_region"]);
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
    // A choice question without two usable options could never be answered, so it is skipped.
    if (q.type === "choice" && readOptions(Array.isArray(q.options) ? q.options : []).length < 2) return false;
    ids.add(q.id);
    return true;
  }).slice(0, MAX_QUESTIONS).map((q) => ({ id: q.id, type: q.type, label: q.label.trim().slice(0, LABEL_LIMIT), required: q.required === true,
    ...(q.type === "choice" ? { options: readOptions(q.options) } : {}) })) : [];
  const title = typeof saved?.title === "string" ? saved.title.trim().slice(0, LABEL_LIMIT) : "";
  const form = { title, labels, hidden, questions };
  if (saved?.layout) form.layout = normalizeLayout(form, saved.layout);
  return form;
}

function defaultWidgets(form) {
  const basic = FIELD_ORDER.map((key) => ({
    key,
    label: form.labels[key] || PROMPTS[key] || OPTIONAL[key] || (key === "consent" ? "Contact consent" : "Writing as an individual"),
    optional: Object.hasOwn(OPTIONAL, key),
    custom: false,
    textarea: key === "message",
    width: HALF_FIELDS.has(key) ? "half" : "full",
    height: "standard",
  }));
  const messageIndex = FIELD_ORDER.indexOf("message");
  basic.splice(messageIndex, 0, ...form.questions.map((q) => ({
    key: questionName(q.id), label: q.label, custom: true, optional: !q.required, textarea: q.type === "textarea",
    width: "full", height: "standard",
  })));
  return basic;
}

function normalizeLayout(form, input) {
  const widgets = new Map(defaultWidgets(form).map((widget) => [widget.key, widget]));
  const fields = [];
  for (const entry of Array.isArray(input?.fields) ? input.fields : []) {
    if (!Array.isArray(entry)) continue;
    const [key, width, height] = entry;
    const widget = widgets.get(key);
    if (!widget) continue;
    fields.push([key, validChoice(FIELD_WIDTHS, width) ? width : widget.width,
      widget.textarea && validChoice(TEXT_HEIGHTS, height) ? height : "standard"]);
    widgets.delete(key);
  }
  for (const widget of widgets.values()) fields.push([widget.key, widget.width, widget.height]);
  return { width: validChoice(FORM_WIDTHS, input?.width) ? input.width : "standard", fields };
}

function inquiryWidgets(form) {
  const widgets = new Map(defaultWidgets(form).map((widget) => [widget.key, widget]));
  return normalizeLayout(form, form.layout).fields.map(([key, width, height]) => ({
    ...widgets.get(key), width, height, hidden: form.hidden.includes(key),
  }));
}

function updateInquiryLayout(form, body) {
  const order = [].concat(body.field_order ?? []).filter((key) => typeof key === "string");
  const known = new Map(inquiryWidgets(form).map((widget) => [widget.key, widget]));
  if (body.remove_widget) {
    const widget = known.get(body.remove_widget);
    if (widget?.custom) form.questions = form.questions.filter((q) => questionName(q.id) !== widget.key);
    else if (widget?.optional && !widget.hidden) form.hidden.push(widget.key);
    else return "That field cannot be removed.";
  }
  if (body.restore_widget) {
    const widget = known.get(body.restore_widget);
    if (!widget?.hidden) return "That field cannot be restored.";
    form.hidden = form.hidden.filter((key) => key !== widget.key);
  }
  const omitted = normalizeLayout(form, form.layout).fields.filter(([key]) => !order.includes(key));
  const fields = order.filter((key) => known.has(key)).map((key) => {
    const widget = known.get(key);
    const width = body["width_" + key];
    const height = body["height_" + key];
    return [key, validChoice(FIELD_WIDTHS, width) ? width : widget.width,
      validChoice(TEXT_HEIGHTS, height) ? height : widget.height];
  });
  const formWidth = validChoice(FORM_WIDTHS, body.form_width) ? body.form_width : form.layout?.width;
  form.layout = normalizeLayout(form, { width: formWidth, fields: [...fields, ...omitted] });
  return null;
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
    // Only the listed options are accepted, so a forged post cannot store free text in a choice answer.
    else if (value && q.type === "choice" && !q.options.includes(value)) errors[name] = "Please choose one of the options.";
    else if (value.length > answerLimit(q.type)) errors[name] = `Please use ${answerLimit(q.type)} characters or fewer.`;
    else if (value) answers.push({ questionId: q.id, label: q.label, answer: value });
  }
  return { values, answers, errors };
}

function inquiryFormView(form = readInquiryForm()) {
  return {
    ...form,
    width: form.layout?.width || "standard",
    widgets: inquiryWidgets(form).filter((widget) => !widget.hidden),
    questions: form.questions.map((q) => ({ ...q, name: questionName(q.id), maxLength: answerLimit(q.type) })),
  };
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
    ...form.questions.map((q) => `${q.label} (${TYPES[q.type]}${q.options ? ": " + q.options.join(" / ") : ""}, ${q.required ? "required" : "optional"})`),
    ...(form.layout ? [
      `Form width: ${FORM_WIDTHS[form.layout.width]}`,
      ...inquiryWidgets(form).filter((widget) => !widget.hidden)
        .map((widget, i) => `${i + 1}. ${widget.label} (${FIELD_WIDTHS[widget.width]}${widget.textarea ? ", " + TEXT_HEIGHTS[widget.height] + " height" : ""})`),
    ] : []),
  ];
}

module.exports = { FORM_KEY, MAX_QUESTIONS, LABEL_LIMIT, MAX_OPTIONS, OPTION_LIMIT, readOptions, OPTIONAL, PROMPTS, TYPES, questionName, answerLimit,
  readInquiryForm, liveInquiryForm, readCustomAnswers, describeInquiryForm, inquiryFormView,
  newFormSlug, formKey, formPath, slugFromPath, isFormKey, listInquiryForms,
  FIELD_WIDTHS, FORM_WIDTHS, TEXT_HEIGHTS, inquiryWidgets, updateInquiryLayout };
