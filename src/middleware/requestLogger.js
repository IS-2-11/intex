// One log line per request: method, path, status, time. Deliberately NOT logged: query strings,
// form bodies, cookies and headers, because those can hold names, emails, messages or tokens
// (and CloudWatch logs are kept for a long time). Health checks are skipped: the load balancer
// calls them every few seconds and they would bury the useful lines.
"use strict";

function requestLogger({ enabled }) {
  return (req, res, next) => {
    if (!enabled || req.path.startsWith("/health/")) return next();
    const start = process.hrtime.bigint();
    res.on("finish", () => {
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      // originalUrl is the full path as requested (req.path is relative inside a mounted router); the query string is cut off. Strip control characters so a visitor can't forge log lines.
      const safePath = req.originalUrl.split("?")[0].replace(/[^\x20-\x7e]/g, "?").slice(0, 200);
      console.log(`${req.method} ${safePath} ${res.statusCode} ${ms.toFixed(0)}ms`);
    });
    next();
  };
}

module.exports = { requestLogger };
