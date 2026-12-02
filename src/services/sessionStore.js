// Server-side sessions in the existing "session" table (sid, sess json, expire), using a small
// Knex store for express-session (fewer dependencies than connect-pg-simple, same table shape).
// The browser only holds the signed random session id; nothing about the user is in the cookie.
"use strict";

const { Store } = require("express-session");

class KnexSessionStore extends Store {
  constructor({ db, now = () => Date.now(), defaultTtlMs = 30 * 60 * 1000, pruneEveryMs = 15 * 60 * 1000 }) {
    super();
    this.db = db;
    this.now = now;
    this.defaultTtlMs = defaultTtlMs;
    // Remove expired rows now and then so the table doesn't grow forever. unref(): don't keep the process alive.
    this.timer = setInterval(() => this.prune().catch(() => {}), pruneEveryMs);
    this.timer.unref();
  }

  prune() {
    return this.db("session").where("expire", "<", new Date()).del();
  }

  close() {
    clearInterval(this.timer);
  }

  expireOf(sess) {
    return sess.cookie?.expires ? new Date(sess.cookie.expires) : new Date(this.now() + this.defaultTtlMs);
  }

  get(sid, cb) {
    this.db("session").where({ sid }).where("expire", ">", new Date()).first("sess")
      .then((row) => cb(null, row ? (typeof row.sess === "string" ? JSON.parse(row.sess) : row.sess) : null), cb);
  }

  set(sid, sess, cb) {
    this.db.raw(
      `INSERT INTO "session" (sid, sess, expire) VALUES (?, ?::json, ?)
       ON CONFLICT (sid) DO UPDATE SET sess = EXCLUDED.sess, expire = EXCLUDED.expire`,
      [sid, JSON.stringify(sess), this.expireOf(sess)]
    ).then(() => cb(null), cb);
  }

  touch(sid, sess, cb) {
    this.db("session").where({ sid }).update({ expire: this.expireOf(sess) }).then(() => cb(null), cb);
  }

  destroy(sid, cb) {
    this.db("session").where({ sid }).del().then(() => cb(null), cb);
  }
}

module.exports = { KnexSessionStore };
