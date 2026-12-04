// Secrets and settings for the local database, kept in var/dev-local.json (var/ is ignored by Git).
// Nothing here is ever used outside a developer's own computer.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const VAR_DIR = path.join(__dirname, "..", "..", "var");
const STATE_FILE = path.join(VAR_DIR, "dev-local.json");
const LOGINS_FILE = path.join(VAR_DIR, "dev-logins.txt");
const DB_DIR = path.join(VAR_DIR, "devdb");

const DEMO_USERS = [
  { email: "admin@example.com", role: "admin" },
  { email: "admin2@example.com", role: "admin", firstName: "Demo", lastName: "Admin Two" }, // second admin: approves site edits
  { email: "editor@example.com", role: "editor" },
  { email: "viewer@example.com", role: "viewer" },
  { email: "field@example.com", role: "field" },
];

const hex = (n) => crypto.randomBytes(n).toString("hex");

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveState(state) {
  fs.mkdirSync(VAR_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
}

module.exports = { VAR_DIR, STATE_FILE, LOGINS_FILE, DB_DIR, DEMO_USERS, hex, loadState, saveState };
