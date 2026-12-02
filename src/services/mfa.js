// TOTP (RFC 6238: 30 second steps, 6 digits, accepts the previous and next step to allow for
// clock drift) plus encrypted storage of the shared secret.
//
// Secrets are encrypted with AES-256-GCM before they go in staff_user.mfa_secret, so a database
// dump or backup alone can't be used to generate codes. The user id is bound in as "additional
// authenticated data": copying one user's encrypted secret onto another row makes decryption fail.
"use strict";

const crypto = require("node:crypto");
const QRCode = require("qrcode");
const { generateSecret, generateURI, verifySync } = require("otplib");

const ISSUER = "Solomon Rise";

function createMfa({ key, now = () => Date.now(), db }) {
  function encrypt(plain, userId) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(`user:${userId}`));
    const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return `v1:${Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url")}`;
  }

  function decrypt(stored, userId) {
    if (typeof stored !== "string" || !stored.startsWith("v1:")) throw new Error("Unknown MFA secret format");
    const raw = Buffer.from(stored.slice(3), "base64url");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(`user:${userId}`));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  }

  // Replay protection. A code is valid for up to ~90 s, so a code that was just used (or watched
  // over a shoulder) must not work a second time. We remember the newest time step used per
  // user in the shared "session" table (a row with sid "mfa-last:<user id>") rather than in
  // memory, so it also holds across restarts and with two app servers. The update is one atomic
  // statement: it only succeeds if the new step is higher than the stored one.
  async function claimStep(userId, step) {
    const expire = new Date(now() + 10 * 60 * 1000);
    const res = await db.raw(
      `INSERT INTO "session" (sid, sess, expire) VALUES (?, ?::json, ?)
       ON CONFLICT (sid) DO UPDATE SET sess = EXCLUDED.sess, expire = EXCLUDED.expire
       WHERE ("session".sess->>'step')::bigint < (EXCLUDED.sess->>'step')::bigint
       RETURNING sid`,
      [`mfa-last:${userId}`, JSON.stringify({ step }), expire]
    );
    return res.rows.length === 1;
  }

  return {
    encrypt,
    decrypt,
    newSecret: () => generateSecret(),
    otpauthUri: (secret, email) => generateURI({ issuer: ISSUER, label: email, secret }),
    // Inline PNG (data: URL) so the page needs no extra request and no inline script.
    qrDataUrl: (uri) => QRCode.toDataURL(uri, { margin: 2, width: 240, errorCorrectionLevel: "M" }),
    // Returns true only for a correct code that has not been used before.
    async verify({ secret, code, userId }) {
      const clean = String(code || "").replace(/\s+/g, "");
      if (!/^\d{6}$/.test(clean)) return false;
      const r = verifySync({ secret, token: clean, epoch: Math.floor(now() / 1000), epochTolerance: 30 });
      if (!r.valid) return false;
      return claimStep(userId, r.timeStep);
    },
  };
}

module.exports = { createMfa };
