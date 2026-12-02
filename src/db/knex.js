// Creates the Knex connection pool. Knex's query builder always sends values as bindings, never
// pasted into SQL text, which is our protection against SQL injection.
"use strict";

const knex = require("knex");

function createDb(config) {
  return knex({
    client: "pg",
    connection: {
      host: config.db.host,
      port: config.db.port,
      database: config.db.database,
      user: config.db.user,
      password: config.db.password,
      ssl: config.db.ssl,
      // A database that stops answering must not hang visitors' requests (or the health check) forever.
      connectionTimeoutMillis: 5000,
      statement_timeout: 10000,
      query_timeout: 10000,
      application_name: "srca-web",
    },
    // Small pool: a t4g.micro and a small RDS instance only allow a few connections, and each
    // Beanstalk instance has its own pool.
    pool: { min: 0, max: 5, idleTimeoutMillis: 30000 },
    acquireConnectionTimeout: 8000,
  });
}

module.exports = { createDb };
