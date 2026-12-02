// `npm run dev:local` creates logins with known passwords and fake data, so it must never run
// against production or any database that is not on this computer.
"use strict";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

// Throws an Error (with a message safe to print) when the environment looks like production or
// points at a database that is not on this machine. Never includes values other than the host name.
function assertLocalOnly(env = process.env) {
  if (String(env.NODE_ENV || "").toLowerCase() === "production") {
    throw new Error("Refusing to run: NODE_ENV is production. dev:local is for your own computer only.");
  }
  const host = String(env.DB_HOST || "").trim().toLowerCase();
  if (host && !LOCAL_HOSTS.has(host)) {
    throw new Error(`Refusing to run: DB_HOST is set to "${env.DB_HOST}", which is not this computer. dev:local only uses its own local database (unset DB_HOST or use localhost).`);
  }
}

module.exports = { assertLocalOnly, LOCAL_HOSTS };
