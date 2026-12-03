// E-01: sending email. A "transport" is any object with  async send({ to, subject, text, html, replyTo })
// that resolves to { messageId } or throws. Three are provided:
//   - SMTP adapter (production, EMAIL_ENABLED=true + SMTP_USER/SMTP_PASS): nodemailer over TLS (used
//     with a dedicated Gmail App Password so any visitor/judge receives real email outside SES sandbox).
//   - SES adapter (production, EMAIL_ENABLED=true without SMTP): Amazon SES v2 over the instance role.
//   - log adapter (development, tests, or email disabled): keeps sends in memory and prints a ONE-LINE
//     summary with a masked address. It never prints a subject, a body or a full address.
// Nothing in this file ever logs message content or a full address.
"use strict";

// "alice@example.com" -> "a***@example.com". Anything that isn't an address becomes "***".
function maskAddress(address) {
  const s = String(address || "");
  const at = s.lastIndexOf("@");
  if (at < 1) return "***";
  return `${s[0]}***${s.slice(at)}`;
}

// Header values (subject, names) must be one line: drop CR, LF and other control characters so
// nothing typed by a visitor can add a header (header injection), then trim and cap the length.
function cleanHeader(value, max = 200) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f20282029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

// Only a first name is ever echoed back to a visitor: letters, marks, spaces, apostrophes and
// hyphens, 40 characters at most. Everything else (digits, URLs, symbols) is dropped.
function safeFirstName(value) {
  const cleaned = String(value ?? "").normalize("NFC").replace(/[^\p{L}\p{M} '’-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 40).trim();
  return cleaned;
}

// Does this error mean "SES sandbox: the recipient isn't verified"?
const isSandboxRejection = (err) => err?.name === "MessageRejected" && /not verified/i.test(String(err.message || ""));

// Errors that will never succeed on retry (bad request, suspended account ...). Others are
// treated as temporary (throttling, network, 5xx) and retried a few times.
const PERMANENT = new Set([
  "MessageRejected", "BadRequestException", "AccountSuspendedException", "SendingPausedException",
  "MailFromDomainNotVerifiedException", "NotFoundException", "InvalidParameterValue", "ValidationException",
]);
const isPermanentError = (err) => PERMANENT.has(err?.name);

function createSesTransport({ region, from, feedbackAddress, client }) {
  let ses = client;
  return {
    name: "ses",
    async send({ to, subject, text, html, replyTo }) {
      if (!ses) {
        const { SESv2Client } = require("@aws-sdk/client-sesv2"); // loaded only when really sending
        ses = new SESv2Client({ region });
      }
      const { SendEmailCommand } = require("@aws-sdk/client-sesv2");
      const out = await ses.send(
        new SendEmailCommand({
          FromEmailAddress: from,
          Destination: { ToAddresses: [to] },
          ReplyToAddresses: replyTo ? [replyTo] : undefined,
          FeedbackForwardingEmailAddress: feedbackAddress || undefined,
          Content: {
            Simple: {
              Subject: { Data: cleanHeader(subject), Charset: "UTF-8" },
              Body: { Text: { Data: text, Charset: "UTF-8" }, Html: { Data: html, Charset: "UTF-8" } },
            },
          },
        })
      );
      return { messageId: out?.MessageId };
    },
  };
}

// Sends via SMTP (configured with a dedicated Gmail App Password in production when SES sandbox
// would otherwise block unverified judges/visitors). Never logs credentials, bodies, or addresses.
function createSmtpTransport({ host, port, secure, user, pass, from, transporter }) {
  let smtp = transporter;
  return {
    name: "smtp",
    async send({ to, subject, text, html, replyTo }) {
      if (!smtp) {
        const nodemailer = require("nodemailer"); // loaded only when SMTP sending is active
        smtp = nodemailer.createTransport({
          host,
          port,
          secure,
          auth: { user, pass },
        });
      }
      const out = await smtp.sendMail({
        from,
        to,
        replyTo: replyTo || undefined,
        subject: cleanHeader(subject),
        text,
        html,
      });
      return { messageId: out?.messageId };
    },
  };
}

function createLogTransport({ logger = console.log, keep = 200 } = {}) {
  const sent = []; // in memory only; tests and local development can inspect it
  return {
    name: "log",
    sent,
    async send(message) {
      sent.push({ ...message, at: new Date() });
      if (sent.length > keep) sent.shift();
      logger(`email[log] to=${maskAddress(message.to)} chars=${String(message.text || "").length}`);
      return { messageId: `log-${sent.length}` };
    },
  };
}

function createTransport(config, { logger } = {}) {
  const e = config.email;
  if (e.useSmtp && e.smtp) return createSmtpTransport(e.smtp);
  if (e.useSes) return createSesTransport({ region: e.region, from: e.from, feedbackAddress: e.staffAlertEmail });
  return createLogTransport({ logger: logger || (config.isTest ? () => {} : console.log) });
}

module.exports = { maskAddress, cleanHeader, escapeHtml, safeFirstName, isSandboxRejection, isPermanentError, createSesTransport, createSmtpTransport, createLogTransport, createTransport };
