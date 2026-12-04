// Personal account settings for the Account page (src/routes/account.js): phone, profile photo,
// text size, light/dark mode, language and the "inquiry assigned to me" email.
//
// Stored in staff_preference (db/migrations/003-staff-account-settings.sql): one optional row per
// staff member, every column nullable, NULL meaning "the default". Name and email stay on staff_user.
//
// WHY it tolerates a missing table: production migrations are run by hand as srac_admin (the app
// login can't create tables, db/README.md). Until 003 runs, every page still works with the
// defaults and the Account page says settings can't be saved yet, instead of the CRM breaking.
"use strict";

const { audit } = require("./audit");

const TEXT_SIZES = ["normal", "large", "larger"];
const THEMES = ["light", "dark", "system"];
const LANGUAGES = [["en", "English"]]; // the CRM's text is English only; more languages need translated text first
const PHOTO_RE = /^staff\/[0-9a-f-]{36}\.webp$/;

const DEFAULTS = Object.freeze({ phone: null, photo_path: null, text_size: "normal", theme: "light", language: "en", notify_assigned: true });

class MissingTableError extends Error {}

const isMissingTable = (err) => err && err.code === "42P01"; // undefined_table

function createAccountSettings({ db }) {
  let missingUntil = 0; // after a "table does not exist", skip the query for a minute

  // The settings with defaults filled in, plus `saved: false` when the table isn't there yet.
  async function get(userId) {
    if (Date.now() < missingUntil) return { ...DEFAULTS, saved: false };
    try {
      const row = await db("staff_preference").where({ user_id: userId }).first();
      const out = { ...DEFAULTS, saved: true };
      for (const key of Object.keys(DEFAULTS)) if (row && row[key] !== null && row[key] !== undefined) out[key] = row[key];
      if (out.photo_path && !PHOTO_RE.test(out.photo_path)) out.photo_path = null;
      return out;
    } catch (err) {
      if (!isMissingTable(err)) throw err;
      missingUntil = Date.now() + 60_000;
      return { ...DEFAULTS, saved: false };
    }
  }

  // Upsert only the given columns. Throws MissingTableError if the migration hasn't run.
  async function save(userId, fields, event) {
    try {
      await db.transaction(async (trx) => {
        await trx("staff_preference")
          .insert({ user_id: userId, ...fields, updated_at: trx.fn.now() })
          .onConflict("user_id")
          .merge({ ...fields, updated_at: trx.fn.now() });
        await audit(trx, { userId, action: "update", recordId: userId, details: { event, fields: Object.keys(fields) } });
      });
      missingUntil = 0;
    } catch (err) {
      if (isMissingTable(err)) {
        missingUntil = Date.now() + 60_000;
        throw new MissingTableError("Settings can't be saved yet: the database update for the Account page hasn't been run.");
      }
      throw err;
    }
  }

  // Assignment emails go out unless the person turned them off (no row or no table = on).
  async function wantsAssignedEmail(userId) {
    return (await get(userId)).notify_assigned !== false;
  }

  return { get, save, wantsAssignedEmail };
}

module.exports = { createAccountSettings, MissingTableError, TEXT_SIZES, THEMES, LANGUAGES, DEFAULTS, PHOTO_RE };
