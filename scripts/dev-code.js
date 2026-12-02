// `npm run dev:code`: prints the current 6-digit two-step code for each local demo login, so you can
// sign in without a phone. Reads the secrets that `npm run dev:local` saved in var/ (local only).
"use strict";

const { generateSync } = require("otplib");
const { STATE_FILE, DEMO_USERS, loadState } = require("./lib/localstate");

const state = loadState();
if (!state.mfaSecrets) {
  console.error(`No demo logins yet. Run  npm run dev:local  first (looked in ${STATE_FILE}).`);
  process.exit(1);
}
const left = 30 - (Math.floor(Date.now() / 1000) % 30);
for (const u of DEMO_USERS) {
  const secret = state.mfaSecrets[u.email];
  if (secret) console.log(`${u.email.padEnd(20)} ${generateSync({ secret })}`);
}
console.log(`(codes change in ${left}s; each code works once, so if sign in says "used", wait for the next one)`);
