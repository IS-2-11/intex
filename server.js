// Starts the web server. Elastic Beanstalk runs this through the Procfile ("web: node server.js")
// and tells us which port to use in PORT (nginx forwards traffic to it).
"use strict";

const { loadConfig } = require("./src/config");
const { createDb } = require("./src/db/knex");
const { createApp } = require("./app");

let config;
try {
  config = loadConfig();
} catch (err) {
  // Print the problem (names of missing settings only) and exit non-zero so the release is
  // marked failed and Beanstalk keeps serving the previous version.
  console.error(err.message);
  process.exit(1);
}

const db = createDb(config);
const app = createApp({ config, db });

app.locals.mailer.start(); // background sender for queued email (E-01)

const server = app.listen(config.port, () => {
  console.log(`SR&C web app listening on port ${config.port} (${config.nodeEnv})`);
});

// Finish in-flight requests and close database connections when Beanstalk stops the app.
function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  server.close(() => app.locals.mailer.stop().then(() => db.destroy()).finally(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10000).unref(); // don't hang forever
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
