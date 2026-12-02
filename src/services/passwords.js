// Password hashing (bcrypt via bcryptjs, pure JavaScript so nothing needs compiling on Elastic
// Beanstalk) and the password rules: at least 12 characters, not a well-known password. No
// "must contain a symbol" rules (they push people to predictable patterns).
"use strict";

const bcrypt = require("bcryptjs");

const MIN_LENGTH = 12;
const MAX_BYTES = 72; // bcrypt ignores anything after 72 bytes, so longer input would give a false sense of strength

// A small list of the most common passwords that are 12+ characters long (shorter ones already fail the length rule).
const COMMON = new Set([
  "password1234", "password12345", "password123456", "passwordpassword", "123456789012", "1234567890123",
  "12345678901234", "123456789abc", "qwertyuiopas", "qwertyuiop12", "qwerty123456", "qwertyqwerty", "1q2w3e4r5t6y",
  "iloveyou1234", "iloveyou12345", "letmein12345", "welcome12345", "welcome123456", "changeme1234", "changeme12345",
  "administrator", "administrator1", "adminadmin12", "admin1234567", "admin12345678", "abcdefghijkl", "abcd12345678",
  "solomonrise1", "solomonrise12", "solomonislands", "solomon12345", "passw0rd1234", "p@ssw0rd1234", "trustno1trustno1",
  "monkey123456", "football1234", "baseball1234", "sunshine1234", "princess1234", "superman1234", "000000000000",
  "111111111111", "aaaaaaaaaaaa", "zxcvbnm12345", "asdfghjkl123", "asdfghjklasdf",
]);

function checkPassword(password, { email = "" } = {}) {
  if (typeof password !== "string" || password.length < MIN_LENGTH) return `Use at least ${MIN_LENGTH} characters.`;
  if (Buffer.byteLength(password) > MAX_BYTES) return `Use at most ${MAX_BYTES} bytes (about ${MAX_BYTES} characters).`;
  const lower = password.toLowerCase();
  if (COMMON.has(lower) || /^(.)\1+$/.test(password)) return "That password is too common. Choose something harder to guess.";
  if (email && lower === String(email).toLowerCase()) return "The password can't be your email address.";
  return null;
}

function createPasswords({ cost = 12 } = {}) {
  // Hash of a random value. Used to spend the same time on an unknown email as on a real one,
  // so response time doesn't reveal which emails have accounts.
  let dummy;
  const dummyHash = () => (dummy ??= bcrypt.hash(`dummy-${Math.random()}`, cost));

  return {
    hash: (password) => bcrypt.hash(password, cost),
    verify: (password, hash) => bcrypt.compare(password, hash),
    async verifyDummy(password) {
      await bcrypt.compare(password, await dummyHash());
      return false;
    },
    // Warm up so the first unknown-email attempt isn't faster than later ones.
    warm: () => dummyHash(),
  };
}

module.exports = { createPasswords, checkPassword, MIN_LENGTH };
