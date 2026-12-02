// A tiny in-memory rate limiter (no extra package, no database table).
//
// Trade-offs we accept for this project:
//  * Counts live in this process only. With two Beanstalk instances a visitor could get 2x the
//    limit, and a restart resets it. That still stops casual form spam; a shared store (e.g. a
//    database table) is the upgrade if it is ever needed.
//  * The visitor's IP address is held in memory only. It is never written to the database or logs
//    (the privacy policy says we don't store IP addresses with inquiries).
"use strict";

function createRateLimiter({ max, windowMs, maxKeys = 10000, now = () => Date.now() }) {
  const hits = new Map(); // key -> array of timestamps (ms) inside the window

  function prune(key, t) {
    const list = (hits.get(key) || []).filter((ts) => t - ts < windowMs);
    if (list.length) hits.set(key, list);
    else hits.delete(key);
    return list;
  }

  return {
    // True if this key is already at the limit (does not count a new hit).
    isLimited(key) {
      return prune(key, now()).length >= max;
    },
    // Record one accepted submission.
    record(key) {
      const t = now();
      const list = prune(key, t);
      list.push(t);
      hits.set(key, list);
      // Memory guard: if an attacker rotates through many addresses, drop the oldest keys
      // (Map keeps insertion order) rather than growing without limit.
      while (hits.size > maxKeys) hits.delete(hits.keys().next().value);
    },
  };
}

module.exports = { createRateLimiter };
