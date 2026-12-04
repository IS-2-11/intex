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
const { createPublicRouter } = require("./src/routes/public");
const { listPublishedBusinesses } = require("./src/services/publicImpact");
const { createInquiryRouter } = require("./src/routes/inquiry");
const { createSession, loadUser, staffCsrf, requireRole } = require("./src/middleware/auth");
const { readPreferences, createPreferencesRouter } = require("./src/middleware/preferences");
const { createAuthRouter } = require("./src/routes/auth");
const { createAccountRouter } = require("./src/routes/account");
const { createAdminRouter } = require("./src/routes/admin");
const { createPasswords } = require("./src/services/passwords");
const { createMfa } = require("./src/services/mfa");
const { createUsers } = require("./src/services/users");
const { createFieldRouter } = require("./src/routes/field");
const { createPhotoStorage } = require("./src/services/photoStorage");
const { createMailer } = require("./src/services/mailer");
const { createInviteLinks } = require("./src/services/inviteLinks");
const { createTransport } = require("./src/services/email");
const { createCrmRouter } = require("./src/routes/crm");
const { createTriage } = require("./src/services/triage");
const { createAiProvider } = require("./src/services/aiProvider");
const { createReviewRouter } = require("./src/routes/reviews");
const { createGeocoder } = require("./src/services/geocode");
const { createContentRouter } = require("./src/routes/content");
const { createConsentAdminRouter, createPublicPhotoRouter } = require("./src/routes/consent");
const { createDataEditorRouter } = require("./src/routes/dataEditor");
const { createDocumentFilesRouter } = require("./src/routes/documentFiles");
const { createRecordPhotosRouter } = require("./src/routes/recordPhotos");
const { siteTextLocals, createSiteEditorRouter, createSiteImageRouter } = require("./src/routes/siteEditor");
const { renderMarkup, secondAdminRequired } = require("./src/services/siteText");
const { inquiryFormView } = require("./src/services/inquiryForm");

// Field app access: signed-in staff with the field, admin or editor role. requireRole sends pages to
// /login?next=... and answers 401/403 JSON under /field/api (the phone shows "sign in again" on 401).
const FIELD_ROLES = ["field", "admin", "editor"];

// fieldGuards / photoStorage / transport / mailer / geocoder can be replaced in tests.
function createApp({
  config, db, now = () => Date.now(), logRequests = !config.isTest,
  fieldGuards = { guardPage: requireRole(...FIELD_ROLES), guardApi: requireRole(...FIELD_ROLES) },
  photoStorage = createPhotoStorage(config),
  transport = createTransport(config),
  mailer = createMailer({ db, config, transport, now }),
  geocoder = createGeocoder(config.geocode || {}),
  aiProvider = createAiProvider(config.ai || { provider: "off" }), // null unless AI_PROVIDER=bedrock
  triage = createTriage({ db, config: { ...config, ai: config.ai || { provider: "off" } }, provider: aiProvider, now }),
}) {
  const app = express();

  app.disable("x-powered-by"); // don't advertise the framework
  app.set("db", db); // read by loadUser (src/middleware/auth.js) so other route files can reuse it
  app.set("config", config);
  app.locals.siteSecondAdmin = secondAdminRequired; // views hide "approve your own draft" only while the rule is on
  app.locals.triage = triage; // tests wait on triage.idle() because triage runs in the background
  app.locals.mailer = mailer; // server.js starts its timer; tests call mailer.processQueue()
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
          // OpenStreetMap map tiles are the only outside images, used by the /impact map (W-09).
          "img-src": ["'self'", "data:", "https://tile.openstreetmap.org"],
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
    res.locals.user = null; // set by loadUser when a staff member is signed in
    res.locals.navBusinesses = []; // filled for public pages just before the public router
    // Editable site text (src/routes/siteEditor.js). Built-in text until siteTextLocals replaces these.
    res.locals.t = (key, fallback) => renderMarkup(fallback);
    res.locals.siteImg = (key, fallback) => fallback;
    res.locals.siteImgCustom = () => false;
    res.locals.siteExtraText = () => null;
    res.locals.inquiryForm = inquiryFormView();
    res.locals.inquiryFormAction = "/inquire";
    res.locals.seImg = () => "";
    res.locals.siteEditMode = null;
    next();
  });

  app.use(parseCookies);
  app.use(readPreferences);
  // Small body limit: the form is a few KB. A bigger POST is rejected (413) before it is parsed.
  // Inquiry responses can include custom questions. Keep the larger allowance scoped to that form.
  app.use("/inquire", express.urlencoded({ extended: false, limit: "96kb", parameterLimit: 100 }));
  app.use(express.urlencoded({ extended: false, limit: "32kb", parameterLimit: 100 }));
  app.use("/preferences", createPreferencesRouter({ isProduction: config.isProduction }));

  const csrf = createCsrf({ secret: config.sessionSecret, secure: config.isProduction, now });
  const limiter = createRateLimiter({ ...config.inquiryRateLimit, now });

  // Staff sign-in: sessions live in the "session" table; loadUser turns a fully signed-in session
  // (password + MFA code) into req.user. Visitors without a session cookie cost no database work.
  const { middleware: sessionMiddleware, store } = createSession({ config, db });
  app.locals.sessionStore = store;
  const staffCsrfInstance = createCsrf({ secret: config.sessionSecret, secure: config.isProduction, now, cookieName: "srca_staff_csrf", cookiePath: "/" });
  const passwords = createPasswords({ cost: config.bcryptCost });
  const users = createUsers({ db, passwords });
  const mfa = createMfa({ key: config.mfaKey, now, db });
  // Signed one-time "choose your password" links for new staff (no extra table; see inviteLinks.js).
  const inviteLinks = createInviteLinks({ secret: config.sessionSecret, baseUrl: config.email.baseUrl, now });
  app.use(sessionMiddleware);
  app.use(loadUser);
  app.use(staffCsrf({ csrf: staffCsrfInstance, now }));
  // Live (or, for an admin in edit/preview mode, draft) site text for every page that renders a view.
  const siteText = siteTextLocals({ db });
  app.use((req, res, next) => (req.method === "GET" && !/^\/(field|photos|site-images|files|api|health)(\/|$)/.test(req.path) ? siteText(req, res, next) : next()));
  // Account page + every signed-in page's display settings (text size, theme, photo): src/routes/account.js.
  app.use("/", createAccountRouter({ db, csrf: staffCsrfInstance, users, passwords, storage: photoStorage }));
  app.use("/", createAuthRouter({ db, config, csrf: staffCsrfInstance, users, passwords, mfa, mailer, inviteLinks, now }));
  app.use("/admin", createAdminRouter({ db, csrf: staffCsrfInstance, users, mailer, inviteLinks, now }));
  app.use("/admin", createCrmRouter({ db, csrf: staffCsrfInstance, mailer, triage, now }));
  app.use("/admin", createReviewRouter({ db, csrf: staffCsrfInstance, storage: photoStorage, now }));
  app.use("/admin", createContentRouter({ db, csrf: staffCsrfInstance }));
  app.use("/admin", createConsentAdminRouter({ db, csrf: staffCsrfInstance }));
  app.use("/admin", createDataEditorRouter({ db, csrf: staffCsrfInstance }));
  // Story and business photos (one WebP + alt text each), uploaded from the Records & lists edit form.
  app.use("/admin", createRecordPhotosRouter({ db, csrf: staffCsrfInstance, storage: photoStorage }));
  app.use("/admin", createSiteEditorRouter({ db, csrf: staffCsrfInstance, storage: photoStorage }));
  app.use("/site-images", createSiteImageRouter({ storage: photoStorage }));
  // Accountability document PDFs: staff upload, /files/<uuid>.pdf, and the yearly ZIP download.
  app.use("/", createDocumentFilesRouter({ db, csrf: staffCsrfInstance, storage: photoStorage, publicDir: path.join(__dirname, "public"), now }));

  // The public header's "Our businesses" dropdown lists every published business, so public pages
  // load that short list (names and slugs only). Staff, field and API requests skip the query.
  app.use(async (req, res, next) => {
    res.locals.navBusinesses = [];
    if (req.method !== "GET" || /^\/(admin|field|photos|api)(\/|$)/.test(req.path)) return next();
    try {
      res.locals.navBusinesses = (await listPublishedBusinesses(db)).map((b) => ({ name: b.program_name, slug: b.slug }));
    } catch {
      /* the menu just shows the overview link */
    }
    next();
  });
  app.use("/", createPublicRouter({ db, csrf, now }));
  app.use("/photos", createPublicPhotoRouter({ db, storage: photoStorage }));
  app.use("/inquire", createInquiryRouter({ db, config, csrf, limiter, now, mailer, triage }));
  app.use("/field", createFieldRouter({ db, config, storage: photoStorage, geocoder, ...fieldGuards, now }));

  app.use(notFound);
  app.use(errorHandler({ isProduction: config.isProduction }));
  return app;
}

module.exports = { createApp };
