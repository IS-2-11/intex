// Health checks for the AWS load balancer (decision D-034).
//   GET /health/live   200 whenever the Node process can answer. Never touches the database, so a
//                      database outage doesn't make the load balancer think the app itself crashed.
//   GET /health/ready  200 only if the app AND the database work; 503 otherwise. Only {"ok": true|false}
//                      is returned: no error text, so nothing about our setup leaks to visitors.
"use strict";

const express = require("express");

const CACHE_MS = 5000; // the load balancer, monitors and visitors can't flood the database
const CHECK_TIMEOUT_MS = 3000;

function createHealthRouter({ db, now = () => Date.now() }) {
  const router = express.Router();
  let cached = null; // { ok, at }
  let inFlight = null; // one check at a time, shared by everyone who asks meanwhile

  async function checkDatabase() {
    try {
      await db.raw("select 1").timeout(CHECK_TIMEOUT_MS);
      return true;
    } catch (err) {
      console.error(`Database health check failed: ${err?.code || err?.name}`);
      return false;
    }
  }

  async function isReady() {
    if (cached && now() - cached.at < CACHE_MS) return cached.ok;
    if (!inFlight) {
      inFlight = checkDatabase()
        .then((ok) => {
          cached = { ok, at: now() };
          return ok;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  }

  router.get("/live", (req, res) => {
    res.set("Cache-Control", "no-store").json({ ok: true });
  });

  router.get("/ready", async (req, res) => {
    const ok = await isReady();
    res.set("Cache-Control", "no-store").status(ok ? 200 : 503).json({ ok });
  });

  return router;
}

module.exports = { createHealthRouter };
