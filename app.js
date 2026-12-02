// Builds the Express app. It is a function (not a global) so tests can create an app with their
// own database and settings. server.js starts it listening.
"use strict";

const path = require("node:path");
const express = require("express");
const expressLayouts = require("express-ejs-layouts");
const helmet = require("helmet");
const compression = require("compression");

const { requestLogger } = require("./src/middleware/requestLogger");
const { parseCookies } = require("./src/middleware/cookies");
const { createCsrf } = require("./src/middleware/csrf");
const { createRateLimiter } = require("./src/middleware/rateLimit");
const { notFound, errorHandler } = require("./src/middleware/errors");
const { createHealthRouter } = require("./src/routes/health");
const publicRoutes = require("./src/routes/public");
const { createInquiryRouter } = require("./src/routes/inquiry");
const { createFieldRouter } = require("./src/routes/field");
const { placeholderGuardPage, placeholderGuardApi } = require("./src/middleware/fieldGuard");
const { createPhotoStorage } = require("./src/services/photoStorage");

// fieldGuards / photoStorage can be replaced (tests do; the login branch passes requireRole).
function createApp({
  config, db, now = () => Date.now(), logRequests = !config.isTest,
  fieldGuards = { guardPage: placeholderGuardPage, guardApi: placeholderGuardApi },
  photoStorage = createPhotoStorage(config),
}) {
  const app = express();

  app.disable("x-powered-by"); // don't advertise the framework
  app.set("trust proxy", config.trustProxyHops); // see config: exact number of proxies in front of us
  app.set("view engine", "ejs");
  app.set("views", path.join(__dirname, "src", "views"));
  app.use(expressLayouts);
  app.set("layout", "layouts/main");

  // Security headers. The Content-Security-Policy only allows our own scripts, styles, fonts and
  // images (no inline scripts or styles), which blocks most injected-script attacks even if a bug
  // ever let one through.
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          "default-src": ["'self'"],
          "script-src": ["'self'"],
          "style-src": ["'self'"],
          "img-src": ["'self'", "data:"],
          "font-src": ["'self'"],
          "connect-src": ["'self'"],
          "form-action": ["'self'"],
          "frame-ancestors": ["'none'"],
          "object-src": ["'none'"],
          "base-uri": ["'self'"],
          // Only force https in production; on http://localhost it would break every asset.
          "upgrade-insecure-requests": config.isProduction ? [] : null,
        },
      },
      // HSTS only in production (the site is HTTPS behind the load balancer there).
      strictTransportSecurity: config.isProduction ? { maxAge: 15552000, includeSubDomains: false } : false,
    })
  );
  app.use(compression());
  app.use(requestLogger({ enabled: logRequests }));

  // Health checks come before everything else that could fail (cookies, bodies, views).
  app.use("/health", createHealthRouter({ db, now }));

  // Static files. Fonts and images rarely change (long cache); css/js aren't fingerprinted, so
  // they get a short cache and a deploy shows up within the hour.
  app.use(
    express.static(path.join(__dirname, "public"), {
      index: false,
      setHeaders(res, filePath) {
        const long = /\.(woff2|webp|svg|png|jpg|ico)$/i.test(filePath);
        res.setHeader("Cache-Control", long ? "public, max-age=2592000" : "public, max-age=3600");
      },
    })
  );

  app.get("/robots.txt", (req, res) => {
    res.type("text/plain").send("User-agent: *\nDisallow: /admin\nDisallow: /field\nDisallow: /api/\n");
  });

  // Defaults every view needs (the layout reads title/description/pageClass/currentPath).
  app.use((req, res, next) => {
    res.locals.currentPath = req.path;
    res.locals.title = "Solomon Rise";
    res.locals.description = "Solomon Rise & Care Association";
    res.locals.pageClass = "";
    next();
  });

  app.use(parseCookies);
  // Small body limit: the form is a few KB. A bigger POST is rejected (413) before it is parsed.
  app.use(express.urlencoded({ extended: false, limit: "32kb", parameterLimit: 100 }));

  const csrf = createCsrf({ secret: config.sessionSecret, secure: config.isProduction, now });
  const limiter = createRateLimiter({ ...config.inquiryRateLimit, now });

  app.use("/", publicRoutes);
  app.use("/inquire", createInquiryRouter({ db, config, csrf, limiter, now }));
  app.use("/field", createFieldRouter({ db, config, storage: photoStorage, ...fieldGuards, now }));

  app.use(notFound);
  app.use(errorHandler({ isProduction: config.isProduction }));
  return app;
}

module.exports = { createApp };
