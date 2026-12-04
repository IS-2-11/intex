// E-01: the outbox. Email is never sent inside a web request. Instead:
//   1. The request writes email_log rows with delivery_status 'queued' IN THE SAME TRANSACTION as
//      the thing that caused them (a saved inquiry, a staff reply), so either both exist or neither.
//   2. After the request commits, kick() starts a background run; a timer (every ~60 s) also runs,
//      so anything missed (a restart, a temporary SES error) is picked up later.
//   3. A run claims ONE queued row at a time with SELECT ... FOR UPDATE SKIP LOCKED inside a short
//      transaction, sends it, and marks it sent / failed / skipped. Two app servers (or two runs)
//      therefore never send the same row twice, and never wait for each other.
// A temporary error (throttling, network) leaves the row 'queued' and retries it in this process
// with growing delays (1, 2, 4, 8 minutes), five attempts in total, then marks it 'failed'. The
// attempt counter lives in memory because email_log has no attempts column (see README).
//
// email_log has no subject/body columns, so the text is rebuilt at send time:
//   Owner notification and Auto-reply: from the saved inquiry (see emailTemplates.js).
//   Staff reply: from the contact_note row written with the reply (note text starts "[Email reply #<email_id>]").
"use strict";

const { audit } = require("./audit");
const { cleanHeader, isSandboxRejection, isPermanentError, maskAddress } = require("./email");
const templates = require("./emailTemplates");
const { createAccountSettings } = require("./accountSettings");

const MAX_ATTEMPTS = 5;
const BACKOFF_MS = [60_000, 120_000, 240_000, 480_000];
const SEND_TIMEOUT_MS = 20_000;
const TIMER_MS = 60_000;
const MAX_PER_RUN = 25;

const withTimeout = (promise, ms) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("send timed out"), { name: "TimeoutError" })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

function createMailer({ db, config, transport, now = () => Date.now(), logger = console }) {
  const email = config.email;
  const accountSettings = createAccountSettings({ db });
  const attempts = new Map(); // email_id -> attempts so far
  const retryAt = new Map(); // email_id -> earliest time of the next attempt
  const pending = new Set(); // background promises (so tests and shutdown can wait for them)
  let timer = null;
  let running = false;
  let again = false;

  const track = (p) => {
    pending.add(p);
    p.finally(() => pending.delete(p));
    return p;
  };
  // Logs the error NAME only: messages can contain addresses.
  const warn = (what, err) => logger.error(`email: ${what} (${err?.name || "Error"})`);

  async function typeId(trx, name) {
    const row = await trx("email_type").where({ type_name: name }).first("email_type_id");
    if (!row) throw new Error(`Missing email_type '${name}'; has db/seed.sql been run?`);
    return row.email_type_id;
  }

  // Call INSIDE the inquiry's transaction. Spam gets no email at all (no auto-reply to a possible
  // victim address, no staff alert noise). No STAFF_ALERT_EMAIL means no owner notification.
  async function enqueueInquiryEmails(trx, { inquiryId, toAddress, isSpam }) {
    if (isSpam) return [];
    const rows = [];
    if (email.staffAlertEmail) rows.push({ inquiry_id: inquiryId, email_type_id: await typeId(trx, "Owner notification"), to_address: email.staffAlertEmail });
    rows.push({ inquiry_id: inquiryId, email_type_id: await typeId(trx, "Auto-reply"), to_address: toAddress });
    return trx("email_log").insert(rows).returning("email_id");
  }

  // Queues a staff reply: email_log row + the reply text in contact_note + audit, one transaction.
  // The audit row holds lengths only, never the subject or body.
  async function enqueueStaffReply({ actorId, inquiryId, subject, body }) {
    return db.transaction(async (trx) => {
      const inq = await trx("inquiry as i").join("contact as c", "c.contact_id", "i.contact_id").where("i.inquiry_id", inquiryId).first("i.inquiry_id", "i.contact_id", "c.email");
      if (!inq) return null;
      const [{ email_id: emailId }] = await trx("email_log")
        .insert({ inquiry_id: inquiryId, email_type_id: await typeId(trx, "Staff reply"), to_address: inq.email })
        .returning("email_id");
      // Lock the contact row so two simultaneous replies get different note numbers.
      await trx("contact").where({ contact_id: inq.contact_id }).forUpdate().first("contact_id");
      const { n } = await trx("contact_note").where({ contact_id: inq.contact_id }).max({ n: "note_num" }).first();
      await trx("contact_note").insert({
        contact_id: inq.contact_id,
        note_num: (n || 0) + 1,
        note_text: `[Email reply #${emailId}] Subject: ${cleanHeader(subject, 150)}\n\n${body}`,
        author_user_id: actorId,
      });
      await trx.raw("UPDATE inquiry SET first_response_at = COALESCE(first_response_at, now()) WHERE inquiry_id = ?", [inquiryId]);
      await audit(trx, { userId: actorId, action: "create", tableName: "inquiry", recordId: inquiryId, details: { event: "staff_reply_queued", email_id: emailId, subject_chars: String(subject).length, body_chars: String(body).length } });
      return { emailId };
    });
  }

  // Builds { to, subject, text, html, replyTo } for a claimed email_log row.
  async function buildMessage(trx, row, typeName) {
    const base = email.baseUrl;
    const info = await trx("inquiry as i")
      .join("contact as c", "c.contact_id", "i.contact_id")
      .join("inquiry_type as it", "it.inquiry_type_id", "i.inquiry_type_id")
      .leftJoin("organization as o", "o.organization_id", "c.organization_id")
      .leftJoin("country as co", "co.country_id", "c.country_id")
      .where("i.inquiry_id", row.inquiry_id)
      .first("i.inquiry_id", "i.contact_id", "c.first_name", "c.last_name", "o.org_name", "co.country_name", "it.type_name");
    if (!info) return null;
    let content;
    if (typeName === "Auto-reply") {
      content = templates.autoReply({ firstName: info.first_name, baseUrl: base });
    } else if (typeName === "Owner notification") {
      const [pillars, supportTypes] = await Promise.all([
        trx("inquiry_pillar as ip").join("pillar as p", "p.pillar_id", "ip.pillar_id").where("ip.inquiry_id", row.inquiry_id).orderBy("p.pillar_id").pluck("p.pillar_name"),
        trx("inquiry_support_type as s").join("support_type as t", "t.support_type_id", "s.support_type_id").where("s.inquiry_id", row.inquiry_id).orderBy("t.support_type_id").pluck("t.support_name"),
      ]);
      content = templates.ownerNotification({ typeName: info.type_name, firstName: info.first_name, lastName: info.last_name, organization: info.org_name, country: info.country_name, pillars, supportTypes, inquiryId: info.inquiry_id, baseUrl: base });
    } else if (typeName === "Staff reply") {
      const note = await trx("contact_note as n").join("staff_user as u", "u.user_id", "n.author_user_id")
        .where("n.contact_id", info.contact_id).where("n.note_text", "like", `[Email reply #${row.email_id}] Subject: %`)
        .first("n.note_text", "u.first_name");
      if (!note) return null;
      const m = note.note_text.match(/^\[Email reply #\d+\] Subject: ([^\n]*)\n\n([\s\S]*)$/);
      if (!m) return null;
      content = templates.staffReply({ subject: m[1], body: m[2], senderFirstName: note.first_name });
    } else {
      return null;
    }
    return { to: row.to_address, replyTo: email.replyTo || undefined, ...content };
  }

  // Claims and handles one row. Returns false when nothing is left to claim.
  async function processOne() {
    const t = now();
    const skipIds = [...retryAt].filter(([, when]) => when > t).map(([id]) => id);
    return db.transaction(async (trx) => {
      const q = trx("email_log").where({ delivery_status: "queued" }).orderBy("email_id").forUpdate().skipLocked();
      if (skipIds.length) q.whereNotIn("email_id", skipIds);
      const row = await q.first();
      if (!row) return false;
      const set = (patch) => trx("email_log").where({ email_id: row.email_id }).update(patch);

      if (!email.enabled) {
        await set({ delivery_status: "skipped" });
        return true;
      }
      try {
        const typeName = (await trx("email_type").where({ email_type_id: row.email_type_id }).first("type_name"))?.type_name;
        const message = await buildMessage(trx, row, typeName);
        if (!message) {
          await set({ delivery_status: "failed" });
          logger.error(`email: cannot build message for email_id ${row.email_id}`);
          return true;
        }
        await withTimeout(transport.send(message), SEND_TIMEOUT_MS);
        await set({ delivery_status: "sent", sent_at: new Date() });
        attempts.delete(row.email_id);
        retryAt.delete(row.email_id);
      } catch (err) {
        if (isSandboxRejection(err)) {
          await set({ delivery_status: "skipped" }); // SES sandbox: recipient not verified. Not an error.
        } else if (isPermanentError(err) || (attempts.get(row.email_id) || 0) + 1 >= MAX_ATTEMPTS) {
          await set({ delivery_status: "failed" });
          warn(`send failed for email_id ${row.email_id}`, err);
          attempts.delete(row.email_id);
          retryAt.delete(row.email_id);
        } else {
          const n = (attempts.get(row.email_id) || 0) + 1;
          attempts.set(row.email_id, n);
          retryAt.set(row.email_id, now() + BACKOFF_MS[Math.min(n - 1, BACKOFF_MS.length - 1)]);
          warn(`temporary send error for email_id ${row.email_id}, attempt ${n}`, err);
        }
      }
      return true;
    });
  }

  // Sends everything that is queued (up to a limit). Safe to run in several places at once.
  async function processQueue() {
    let handled = 0;
    while (handled < MAX_PER_RUN && (await processOne())) handled++;
    return handled;
  }

  // Start a run soon without making the caller wait. Overlapping calls collapse into one more run.
  function kick() {
    if (running) {
      again = true;
      return;
    }
    running = true;
    track(
      (async () => {
        try {
          do {
            again = false;
            await processQueue();
          } while (again);
        } catch (err) {
          warn("sender run failed", err);
        } finally {
          running = false;
        }
      })()
    );
  }

  function start() {
    if (timer) return;
    timer = setInterval(kick, TIMER_MS);
    timer.unref();
    kick(); // pick up anything left from before a restart
  }
  async function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    await Promise.allSettled([...pending]);
  }
  const idle = () => Promise.allSettled([...pending]);

  // Staff security notices (password changed, MFA reset ...). email_log needs an inquiry id, so
  // these cannot use the outbox: they are sent right away in the background, never block or fail
  // the request, and the outcome is recorded in audit_log (no address, no content).
  function notifyStaff(userId, event, actorId = null) {
    return track(
      (async () => {
        let outcome = "failed";
        try {
          const user = await db("staff_user").where({ user_id: userId }).first("email", "first_name");
          if (!user) return;
          if (!email.enabled) {
            outcome = "skipped";
          } else {
            const content = templates.securityNotice({ event, firstName: user.first_name, baseUrl: email.baseUrl });
            try {
              await withTimeout(transport.send({ to: user.email, replyTo: email.replyTo || undefined, ...content }), SEND_TIMEOUT_MS);
              outcome = "sent";
            } catch (err) {
              outcome = isSandboxRejection(err) ? "skipped" : "failed";
              if (outcome === "failed") warn(`security notice failed for ${maskAddress(user.email)}`, err);
            }
          }
          await audit(db, { userId: actorId ?? userId, action: "update", recordId: userId, details: { event: "security_notice", notice: event, outcome } });
        } catch (err) {
          warn("security notice error", err);
        }
      })()
    );
  }

  // Staff invite ("choose your password" link). Unlike notifyStaff this one is AWAITED by the
  // admin request, because the page must know the outcome: if the email was not sent, the admin
  // is shown the link once instead so the new user can still get in. Returns "sent", "skipped"
  // (email off, or SES sandbox refused the address) or "failed". The audit row holds the outcome
  // only: never the address, never the link (the link is a password-equivalent secret).
  function sendStaffInvite({ userId, link, actorId = null }) {
    return track(
      (async () => {
        let outcome = "failed";
        try {
          const user = await db("staff_user as u").join("role as r", "r.role_id", "u.role_id").where("u.user_id", userId)
            .first("u.email", "u.first_name", "r.role_name");
          if (!user) return "failed";
          if (!email.enabled) {
            outcome = "skipped";
          } else {
            const content = templates.staffInvite({ firstName: user.first_name, email: user.email, roleName: user.role_name, link });
            try {
              await withTimeout(transport.send({ to: user.email, replyTo: email.replyTo || undefined, ...content }), SEND_TIMEOUT_MS);
              outcome = "sent";
            } catch (err) {
              outcome = isSandboxRejection(err) ? "skipped" : "failed";
              if (outcome === "failed") warn(`staff invite failed for ${maskAddress(user.email)}`, err);
            }
          }
          await audit(db, { userId: actorId ?? userId, action: "update", recordId: userId, details: { event: "staff_invite", outcome } });
        } catch (err) {
          warn("staff invite error", err);
        }
        return outcome;
      })()
    );
  }

  function notifyInquiryOwner({ ownerUserId, inquiryId, actorId }) {
    return track(
      (async () => {
        let outcome = "failed";
        try {
          const [owner, inq] = await Promise.all([
            db("staff_user").where({ user_id: ownerUserId, is_active: true }).first("email", "first_name"),
            db("inquiry as i").join("contact as c", "c.contact_id", "i.contact_id").join("inquiry_type as it", "it.inquiry_type_id", "i.inquiry_type_id")
              .where("i.inquiry_id", inquiryId).first("i.inquiry_id", "it.type_name", "c.first_name", "c.last_name"),
          ]);
          if (!owner || !inq) return;
          if (!(await accountSettings.wantsAssignedEmail(ownerUserId))) {
            outcome = "turned_off"; // the owner switched this email off on their Account page
          } else if (!email.enabled) {
            outcome = "skipped";
          } else {
            const content = templates.inquiryAssigned({
              firstName: owner.first_name,
              inquiryId,
              typeName: inq.type_name,
              contactName: `${inq.first_name} ${inq.last_name}`,
              baseUrl: email.baseUrl,
            });
            try {
              await withTimeout(transport.send({ to: owner.email, replyTo: email.replyTo || undefined, ...content }), SEND_TIMEOUT_MS);
              outcome = "sent";
            } catch (err) {
              outcome = isSandboxRejection(err) ? "skipped" : "failed";
              if (outcome === "failed") warn(`owner notice failed for ${maskAddress(owner.email)}`, err);
            }
          }
          await audit(db, { userId: actorId, action: "update", tableName: "inquiry", recordId: inquiryId, details: { event: "owner_notified", owner_user_id: ownerUserId, outcome } });
        } catch (err) {
          warn("owner notice error", err);
        }
      })()
    );
  }

  return { enqueueInquiryEmails, enqueueStaffReply, processQueue, kick, start, stop, idle, notifyStaff, notifyInquiryOwner, sendStaffInvite, transport };
}

module.exports = { createMailer };
