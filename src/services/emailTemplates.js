// E-01: the wording of every email. Plain, warm and short. Each builder returns { subject, text, html }.
//
// Two privacy rules shape these:
//  * The auto-reply goes to whatever address a visitor typed, so it must not repeat anything they
//    wrote except a sanitised first name; otherwise the form could be used to send text of the
//    attacker's choosing to a stranger.
//  * Staff inboxes get a summary and a link, not the message itself, so personal details stay in
//    the database behind sign-in rather than in mail archives.
"use strict";

const { cleanHeader, escapeHtml, safeFirstName } = require("./email");

const SIGN_OFF = "Solomon Rise & Care Association";

// Turns plain text into simple HTML: escaped, with paragraphs and line breaks.
function paragraphsHtml(text) {
  return String(text).split(/\n{2,}/).map((p) => `<p>${escapeHtml(p.trim()).replace(/\n/g, "<br>")}</p>`).join("\n");
}

function wrap(text, htmlBody) {
  const html = `<!doctype html><html lang="en"><body style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#1c2b33;max-width:36rem">${htmlBody}</body></html>`;
  return { text, html };
}

function autoReply({ firstName, baseUrl }) {
  const name = safeFirstName(firstName);
  const greeting = name ? `Hello ${name},` : "Hello,";
  const privacy = `${baseUrl}/privacy`;
  const text = [
    greeting,
    "Thank you for contacting Solomon Rise & Care Association. We have received your message.",
    "What happens next: a member of our team will read it and reply by email, usually within five working days. You do not need to send it again.",
    `We only use your details to answer your enquiry. You can read how we look after them here: ${privacy}`,
    `With thanks,\n${SIGN_OFF}`,
    "This is an automatic message. If you did not send a message to us, you can ignore it.",
  ].join("\n\n");
  const html = [
    `<p>${escapeHtml(greeting)}</p>`,
    "<p>Thank you for contacting Solomon Rise &amp; Care Association. We have received your message.</p>",
    "<p><strong>What happens next:</strong> a member of our team will read it and reply by email, usually within five working days. You do not need to send it again.</p>",
    `<p>We only use your details to answer your enquiry. You can read how we look after them in our <a href="${escapeHtml(privacy)}">privacy policy</a>.</p>`,
    `<p>With thanks,<br>${escapeHtml(SIGN_OFF)}</p>`,
    '<p style="color:#5a6a72;font-size:14px">This is an automatic message. If you did not send a message to us, you can ignore it.</p>',
  ].join("\n");
  return { subject: "We received your message", ...wrap(text, html) };
}

// info: { typeName, firstName, lastName, organization, country, pillars[], supportTypes[], inquiryId }
function ownerNotification({ typeName, firstName, lastName, organization, country, pillars = [], supportTypes = [], inquiryId, baseUrl }) {
  const link = `${baseUrl}/admin/inquiries/${inquiryId}`;
  const name = cleanHeader(`${firstName} ${lastName}`, 120);
  const rows = [
    ["Type", typeName],
    ["Name", name],
    ["Organization", organization || "(individual)"],
    ["Country", country || "(not given)"],
    ["Pillars", pillars.length ? pillars.join(", ") : "(none chosen)"],
    ["Support", supportTypes.length ? supportTypes.join(", ") : "(none chosen)"],
  ];
  const text = [
    "A new enquiry has arrived on the Solomon Rise website.",
    rows.map(([k, v]) => `${k}: ${v}`).join("\n"),
    `Read it and reply (staff sign-in required): ${link}`,
    "The message itself is not included here on purpose, to keep personal details out of email.",
  ].join("\n\n");
  const html = [
    "<p>A new enquiry has arrived on the Solomon Rise website.</p>",
    `<table cellpadding="4" style="border-collapse:collapse">${rows.map(([k, v]) => `<tr><td><strong>${escapeHtml(k)}</strong></td><td>${escapeHtml(v)}</td></tr>`).join("")}</table>`,
    `<p><a href="${escapeHtml(link)}">Read it and reply</a> (staff sign-in required).</p>`,
    '<p style="color:#5a6a72;font-size:14px">The message itself is not included here on purpose, to keep personal details out of email.</p>',
  ].join("\n");
  return { subject: cleanHeader(`New ${typeName} enquiry: ${name}`, 150), ...wrap(text, html) };
}

// A reply written by staff: their text, escaped, with a short footer.
function staffReply({ subject, body, senderFirstName }) {
  const who = safeFirstName(senderFirstName);
  const footer = `${who ? `${who}, ` : ""}${SIGN_OFF}`;
  const text = `${String(body).trim()}\n\n--\n${footer}`;
  const html = `${paragraphsHtml(body)}\n<p>--<br>${escapeHtml(footer)}</p>`;
  return { subject: cleanHeader(subject, 150) || "Your message to Solomon Rise", ...wrap(text, html) };
}

const NOTICES = {
  password_changed: "Your password was changed.",
  password_reset: "An administrator reset your password.",
  mfa_reset: "An administrator reset your two-step sign in.",
  mfa_enabled: "Two-step sign in was turned on for your account.",
};

function securityNotice({ event, firstName, baseUrl }) {
  const what = NOTICES[event] || "Your account security settings changed.";
  const name = safeFirstName(firstName);
  const text = [
    name ? `Hello ${name},` : "Hello,",
    `${what} This is a notice about your Solomon Rise staff account.`,
    "If you did this, there is nothing more to do. If you did not, contact an administrator straight away.",
    `Staff sign in: ${baseUrl}/login`,
    SIGN_OFF,
  ].join("\n\n");
  const html = [
    `<p>${escapeHtml(name ? `Hello ${name},` : "Hello,")}</p>`,
    `<p>${escapeHtml(what)} This is a notice about your Solomon Rise staff account.</p>`,
    "<p>If you did this, there is nothing more to do. If you did not, contact an administrator straight away.</p>",
    `<p>${escapeHtml(SIGN_OFF)}</p>`,
  ].join("\n");
  return { subject: "Security notice for your Solomon Rise staff account", ...wrap(text, html) };
}

function inquiryAssigned({ firstName, inquiryId, typeName, contactName, baseUrl }) {
  const link = `${baseUrl}/admin/inquiries/${inquiryId}`;
  const name = safeFirstName(firstName);
  const who = cleanHeader(contactName, 120);
  const text = [
    name ? `Hello ${name},` : "Hello,",
    `An inquiry (#${inquiryId}, ${cleanHeader(typeName, 40)} from ${who}) was assigned to you.`,
    `Open it in the staff workspace: ${link}`,
    SIGN_OFF,
  ].join("\n\n");
  const html = [
    `<p>${escapeHtml(name ? `Hello ${name},` : "Hello,")}</p>`,
    `<p>An inquiry (#${inquiryId}, ${escapeHtml(typeName)} from ${escapeHtml(who)}) was assigned to you.</p>`,
    `<p><a href="${escapeHtml(link)}">Open inquiry #${inquiryId}</a> (staff sign-in required).</p>`,
    `<p>${escapeHtml(SIGN_OFF)}</p>`,
  ].join("\n");
  return { subject: cleanHeader(`Inquiry #${inquiryId} assigned to you`, 150), ...wrap(text, html) };
}

// New staff account (and "Resend invite"): a one-time link to choose a password. The link is a
// secret, so it appears only in this email to the user's own address. Role labels match the
// Staff users page ('editor' is shown as Staff).
const ROLE_LABELS = { admin: "Administrator", editor: "Staff", viewer: "Viewer", field: "Field staff" };
function staffInvite({ firstName, email, roleName, link }) {
  const name = safeFirstName(firstName);
  const role = ROLE_LABELS[roleName] || cleanHeader(roleName, 40);
  const signInEmail = cleanHeader(email, 254);
  const text = [
    name ? `Hello ${name},` : "Hello,",
    "An administrator created a Solomon Rise staff account for you.",
    `Your sign-in email: ${signInEmail}\nYour role: ${role}`,
    `Choose your password here: ${link}`,
    "This link works once and expires in 72 hours. After choosing a password you'll set up two-step sign-in with an authenticator app the first time you sign in.",
    "If you weren't expecting this, you can ignore this email.",
    SIGN_OFF,
  ].join("\n\n");
  const html = [
    `<p>${escapeHtml(name ? `Hello ${name},` : "Hello,")}</p>`,
    "<p>An administrator created a Solomon Rise staff account for you.</p>",
    `<p>Your sign-in email: ${escapeHtml(signInEmail)}<br>Your role: ${escapeHtml(role)}</p>`,
    `<p><a href="${escapeHtml(link)}">Choose your password</a></p>`,
    "<p>This link works once and expires in 72 hours. After choosing a password you'll set up two-step sign-in with an authenticator app the first time you sign in.</p>",
    "<p>If you weren't expecting this, you can ignore this email.</p>",
    `<p>${escapeHtml(SIGN_OFF)}</p>`,
  ].join("\n");
  return { subject: "Set up your Solomon Rise staff account", ...wrap(text, html) };
}

module.exports = { autoReply, ownerNotification, staffReply, securityNotice, inquiryAssigned, staffInvite, NOTICES };
