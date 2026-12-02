// The config loader must refuse to start production with missing or unsafe settings.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadConfig } = require("../src/config");

const GOOD_PROD = {
  NODE_ENV: "production",
  PORT: "8080",
  DB_HOST: "db.example.internal",
  DB_PORT: "5432",
  DB_NAME: "srac",
  DB_USER: "srac_app",
  DB_PASSWORD: "not-a-real-password",
  DB_SSL: "true",
  SESSION_SECRET: "x".repeat(40),
};

test("production with every setting loads and verifies the database certificate", () => {
  const cfg = loadConfig(GOOD_PROD);
  assert.equal(cfg.isProduction, true);
  assert.equal(cfg.db.ssl.rejectUnauthorized, true);
  assert.match(cfg.db.ssl.ca, /BEGIN CERTIFICATE/);
  assert.equal(cfg.trustProxyHops, 2);
});

test("production fails fast and names every missing setting (never values)", () => {
  assert.throws(
    () => loadConfig({ NODE_ENV: "production", PORT: "8080" }),
    (err) => {
      for (const name of ["DB_HOST", "DB_NAME", "DB_USER", "DB_PASSWORD", "SESSION_SECRET"]) assert.match(err.message, new RegExp(name));
      return true;
    }
  );
});

test("production refuses a short SESSION_SECRET and an unencrypted database link", () => {
  assert.throws(() => loadConfig({ ...GOOD_PROD, SESSION_SECRET: "short" }), /SESSION_SECRET/);
  assert.throws(() => loadConfig({ ...GOOD_PROD, DB_SSL: "false" }), /DB_SSL/);
});

test("development works with no settings and generates a throwaway secret", () => {
  const cfg = loadConfig({});
  assert.equal(cfg.isProduction, false);
  assert.equal(cfg.db.ssl, false);
  assert.ok(cfg.sessionSecret.length >= 32);
  assert.equal(cfg.trustProxyHops, 0);
});

test("a bad PORT is rejected", () => {
  assert.throws(() => loadConfig({ PORT: "abc" }), /PORT/);
});
