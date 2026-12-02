// Builds the Express app for tests, against the throwaway database, with a controllable clock so
// "the visitor took 10 seconds to fill the form" doesn't need real waiting.
"use strict";

const { loadConfig } = require("../../src/config");
const { createDb } = require("../../src/db/knex");
const { createApp } = require("../../app");

// appOptions: extra createApp options (tests of the field app pass fake login guards and photo storage).
function makeTestApp(dbEnv, overrides = {}, appOptions = {}) {
  const config = { ...loadConfig({ NODE_ENV: "test", ...dbEnv, SESSION_SECRET: "test-secret-test-secret-test-secret-1234" }), ...overrides };
  const db = createDb(config);
  const clock = { t: Date.now() };
  const app = createApp({ config, db, now: () => clock.t, logRequests: false, ...appOptions });
  return { app, db, config, clock };
}

// Reads the hidden CSRF token out of the form HTML.
function extractToken(html) {
  const m = html.match(/name="_csrf" value="([^"]+)"/);
  return m ? m[1].replace(/&#34;/g, '"').replace(/&amp;/g, "&") : null;
}

module.exports = { makeTestApp, extractToken };
