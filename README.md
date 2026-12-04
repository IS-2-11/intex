# SR&C INTEX project (Team 2-11)

A website, admin site and offline-first field app for Solomon Rise & Care (SR&C), a nonprofit in
the Solomon Islands. Right now the app has the **public site**, the **inquiry form**
(saved to PostgreSQL), **staff sign in** (password + authenticator code, roles, user admin, audit log),
the **offline field app** (`/field`), **email** (Amazon SES) and the first **CRM** pages (`/admin/inquiries`).
Plan, status and team workflow live in the team's OneDrive (`PLAN.md` section 7, `PROGRESS.md`).

- [`db/`](db/README.md): database schema (54 tables), lookup data and how to apply them
- [`infra/`](infra/README.md): AWS templates, setup guide and the old hosting test page
- [`docs/admin-guide.md`](docs/admin-guide.md): plain-language guide for SR&C staff (sign in, review reports, publish, CRM, consent)
- [`docs/runbook.md`](docs/runbook.md): running the live site (deploy, roll back, health and logs, restore, secrets, AI off, sample data)

**This repository is public.** Never add passwords, keys, `.env` files, AWS account numbers, or
real data about SR&C's staff, donors or families. The plan and progress tracker live in the
team's OneDrive INTEX folder (`PLAN.md`, `PROGRESS.md`), not in this repository.

## Run it on your computer

Quickest (only Node 24 needed, Windows or Mac):

```bash
npm ci
npm run dev:local        # first run takes about a minute; then open http://localhost:3000
```

It starts its own PostgreSQL 18 (kept in `var/devdb/`), loads the tables, lookups and FAKE demo data, and
starts the app. Ctrl+C stops both. Sign in at `/login` as `admin@example.com`, `editor@example.com`,
`viewer@example.com` or `field@example.com`; the password is `LOCAL_DEMO_PASSWORD` from your `.env`, or the
generated one in `var/dev-logins.txt`. For the two-step code run `npm run dev:code` in a second terminal.
`npm run dev:local -- --reset` recreates the local database. It refuses to run against a non-local database.

With your own PostgreSQL instead:

You need Node.js 24 and PostgreSQL 18.

```bash
npm ci
cp .env.example .env        # then set DB_PASSWORD if your local PostgreSQL needs one
# Create the database and tables once (see db/README.md for the roles it expects):
psql -d srac -f db/schema.sql
psql -d srac -f db/seed.sql
npm run dev                 # http://localhost:3000
```

Don't have PostgreSQL? `npm test` starts its own throwaway PostgreSQL 18 for the tests, so you can
still check your changes.

## Settings (environment variables)

Elastic Beanstalk sets these in production; locally they come from `.env` (see `.env.example`).
The app refuses to start in production if a required one is missing.

| Name | Purpose |
|---|---|
| `NODE_ENV` | `production` on AWS. Turns on strict settings and hides error details. |
| `PORT` | Port to listen on (Beanstalk sets it; nginx forwards to it). |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | Database login. In production the user is `srac_app`. |
| `DB_SSL` | `true` on RDS: encrypted connection that verifies the RDS certificate (`db/certs/`). Required in production. |
| `SESSION_SECRET` | Secret (32+ random characters) that signs the form's security token. **Required in production.** |
| `MFA_ENCRYPTION_KEY` | Optional but recommended in production: 64 hex characters (32 bytes) that encrypt staff MFA secrets. Make one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. If unset, the key is derived from `SESSION_SECRET` (see below). |
| `TRUST_PROXY_HOPS` | Proxies in front of the app. Defaults to 2 in production (load balancer + nginx) and 0 locally. |
| `EMAIL_ENABLED` | `true` turns email on (Amazon SES in production, a log-only transport elsewhere). Default `false`: queued mail is marked `skipped`. |
| `EMAIL_FROM` | The SES-verified From address (stack `srac-prod-email` output `FromAddress`). Required in production when email is on. |
| `EMAIL_REPLY_TO` | Shared team mailbox for `Reply-To` (the From domain has no mailbox). Required in production when email is on. |
| `STAFF_ALERT_EMAIL` | Who gets the "new enquiry" notice. Unset = no owner notification. Also used as SES's feedback (bounce) forwarding address. |
| `PUBLIC_BASE_URL` | Site address used in email links. Defaults to the production site, or `http://localhost:PORT` locally. |
| `PHOTOS_BUCKET` | Name of the private S3 bucket for field photos. The app uses the server's AWS role (no keys). **Without it, photo uploads in production answer 503**; in development they go to a local folder. |
| `PHOTOS_LOCAL_DIR` | Development only: folder for photos when there is no bucket (default `var/photos/`, ignored by Git). |
| `AWS_REGION` | AWS region for SES and S3 (default `us-east-2`; Beanstalk/EC2 usually sets it). No keys: the instance role signs requests. |

## Email (E-01)

- **Outbox:** saving an inquiry also inserts `email_log` rows (`Owner notification` to `STAFF_ALERT_EMAIL`, `Auto-reply` to the visitor; none for spam) with status `queued`, in the same database transaction. After the request commits, a background sender (`src/services/mailer.js`) sends queued rows; a timer runs it every 60 s too. Each row is claimed with `SELECT ... FOR UPDATE SKIP LOCKED` in a short transaction, so two app servers never send the same row twice. The visitor never waits for, or sees an error from, email.
- **Statuses:** `sent` (with `sent_at`), `failed` (permanent SES error, or 5 temporary errors in a row), `skipped` (email disabled, or SES sandbox said the recipient is not verified). Temporary errors keep the row `queued` and retry in that process after 1, 2, 4, 8 minutes; the attempt count is in memory (a restart resets it) because `email_log` has no attempts column.
- **Sandbox:** while SES is in sandbox, only verified addresses can receive mail; everything else becomes `skipped` (not an error). Verify a test address in SES to try it, or ask AWS for production access.
- **Content:** `email_log` has no subject or body, so the text is rebuilt at send time (`src/services/emailTemplates.js`). The auto-reply repeats nothing the visitor wrote except a sanitised first name (so the form cannot be used to send chosen text to strangers). The owner notice has type, name, organization, country, pillars and support plus a link; the message stays in the database behind sign in. Staff reply text is stored as a `contact_note` ("[Email reply #id] ...") and read back by the sender. Subjects and names have CR/LF removed; everything in HTML is escaped.
- **Staff pages:** `/admin/inquiries` (admin, editor, viewer; filter by status; 25 per page) and `/admin/inquiries/:id` (admin and editor can change CRM status and send a reply; viewers read only; the field role gets 403). Status changes and replies are audited (never the reply text).
- **Security notices:** when a staff password is changed/reset or MFA is enabled/reset, that person is emailed directly in the background (`email_log` needs an inquiry, so it cannot hold these). The outcome (sent/skipped/failed, no address) goes in the audit log.
- **Logs** never contain bodies, subjects or full addresses (addresses are masked like `a***@example.com`).
- **Test locally:** `npm test` uses a fake transport. To see mail in dev, run with `EMAIL_ENABLED=true STAFF_ALERT_EMAIL=alerts@example.org` (not production, so the log transport is used) and submit /inquire: the console prints one masked line per email and the rows show `sent` in `email_log`. Real SES only runs when `NODE_ENV=production`.

## Staff sign in, MFA and roles (P-02, P-03, P-04)

- **Pages:** `/login`, `/mfa/setup` (first time: QR code + key), `/mfa/verify`, `POST /logout`,
  `/account/password`, `/admin` (staff home), `/admin/users` (admin only), `/admin/audit` (admin only).
  The footer has a small "Staff sign in" link.
- **Sessions:** stored in the `session` table; the cookie `srca_sid` holds only a signed random id
  (httpOnly, SameSite=Lax, Secure in production). The id is replaced after the password step and
  again after the code step. Idle timeout 30 min (sliding), absolute limit 12 h. Every request
  re-reads the account, so deactivating a user or changing a role applies at once. Changing a
  password signs the user out of their other sessions.
- **Passwords:** bcrypt (cost 12 via `bcryptjs`), at least 12 characters, a small common-password list is refused.
  Unknown email, wrong password and inactive account give the same message and take the same time.
  Failed attempts are limited (10 per address and 5 per account per 15 minutes, in memory like the inquiry limiter).
- **MFA:** TOTP (RFC 6238, 6 digits, 30 s, previous/next step accepted). The secret is encrypted with
  AES-256-GCM (bound to the user id) in `staff_user.mfa_secret`. A used code can't be used again: the newest
  used time step per user is kept in the `session` table (row `mfa-last:<id>`), so it works across restarts and
  several servers. There are no recovery codes (D-037): an admin uses "Reset two-step" on /admin/users.
- **Encryption key trade-off:** with `MFA_ENCRYPTION_KEY` unset the key is derived from `SESSION_SECRET`
  (HKDF-SHA256, info `srca-mfa-v1`). That needs no extra setting, but changing `SESSION_SECRET` later makes all
  stored MFA secrets unreadable (every user would need an MFA reset). Set `MFA_ENCRYPTION_KEY` in production
  to keep the two independent. Losing or changing that key has the same effect.
- **Roles:** `loadUser`, `requireLogin`, `requireRole(...names)` in `src/middleware/auth.js` (`req.user` is
  `{ user_id, email, first_name, last_name, role_name, can_publish }`). Paths under `/api` and `/field/api` get JSON
  401/403; pages get a redirect to `/login?next=...` or a 403 page. `next` can only be a same-site path.
  Views can use `<%= csrfToken() %>` in a hidden `_csrf` field for any staff form.
- **Publishing:** put `requirePublish` on **every** route that makes something public (publish a story, page,
  program or photo). It checks `role.can_publish` from the database (admin and editor yes, viewer and field no),
  so hiding the button is not enough and SRCA can change who publishes without a code change.
- **Last admin rule:** the last active admin can't be deactivated or demoted. The admin pages warn while there are fewer than 2.
- **Audit log:** `audit(db, { userId, action, tableName, recordId, details })` in `src/services/audit.js`. The
  table only allows the actions create/update/delete/publish/withdraw/export/login, so finer events (logout, mfa_reset, role_changed...) are in `details.event`.

### Create the first admin

Run this once per database from a machine that can reach it (never commit the values; the password is never printed):

```bash
# same DB_* settings as the app (DB_SSL=true uses the RDS certificate in db/certs)
ADMIN_EMAIL=you@example.org ADMIN_FIRST_NAME=First ADMIN_LAST_NAME=Last node scripts/create-admin.js
# it asks for the password (hidden) unless ADMIN_PASSWORD is set; it refuses an email that already exists
```

The new admin signs in at `/login`, scans the QR code and is in. Then create the second admin under /admin/users.

### Grader logins (one per role)

Run this once against production before submitting (same DB_* settings, plus the SAME `MFA_ENCRYPTION_KEY`
(or `SESSION_SECRET`) the app uses, or the codes won't match):

```bash
node scripts/create-grader-accounts.js   # asks for one password (hidden) for all four accounts
```

**Without two-step sign in (what we use for the TAs, D-069):** `node scripts/create-grader-accounts.js --no-mfa`
makes the same 4 logins password-only. Only these 4 addresses on the reserved `srca.example` domain can skip the code
step (`src/routes/auth.js`), login rate limits still apply, and each sign-in is audited as `login_success_mfa_exempt`.
After grading: `node scripts/create-grader-accounts.js --disable`.

Without `--no-mfa`, it creates or resets `grader-admin@srca.example`, `grader-editor@…`, `grader-viewer@…` and `grader-field@…` with
two-step sign in already on, and prints each account's MFA key once. Put the emails, password and keys in the
submission (never in the repo). Each TA adds the keys to their own authenticator app, so any number of TAs can
sign in and nobody is locked out by whoever scanned first. Running it again replaces the password and keys.

What each role can do, and a suggested demo order for the presentation: [docs/roles-and-test-accounts.md](docs/roles-and-test-accounts.md).

### Sample CRM data

`scripts/crm-sample.js` adds an invented set of CRM records so the inquiry screens have something to show:
15 fictional organizations, 30 contacts, 34 inquiries over the last ~90 days (7 still unanswered, 3 spam),
36 staff notes and 6 additional contacts. Every sample email is `name+sample@example.com`, which is also how
`remove` finds them; no organization is a public partner and no email is sent. Owners and note authors are
the database's active admin/editor staff. Needs the team's OK before running against production.

```bash
node scripts/crm-sample.js status   # count the sample records (same DB_* settings as the app)
node scripts/crm-sample.js load     # add them; refuses if they are already there
node scripts/crm-sample.js remove   # delete every sample record again
```

`scripts/field-sample.js` (same `load` / `remove` / `status` commands) adds 6 invented programs and 22 field entries (19 approved) so the public home numbers are not 0. Everything is marked "(sample)", "[Sample]" or a fixed `5a5a5a5a-0000-4000-8000-` entry id, and `remove` deletes only those rows. Needs Charlie's OK before running against production.

The production database is only reachable from inside AWS, so run it on the Beanstalk instance through
Session Manager, from `/var/app/current`, with the running app's own settings (nothing is printed):

```bash
PID=$(pgrep -f "node server.js" | head -1); NODE=$(command -v node); sudo xargs -0 -a /proc/$PID/environ sh -c 'exec env -i "$@" '"$NODE"' scripts/crm-sample.js status' _
```

### Sample About-page profiles

`scripts/sample-profiles.js` adds six fictional leadership and board profiles (Lani Wale, Peter Nasi, Ruth Bisi,
Daniel Ramo, Anna Talo, Simon Kavo) as normal Team & Named Contacts rows, so staff can edit or delete them in
Records & lists. A row whose portrait is `/assets/sample-portrait-N.webp` is shown on /about with a "Sample
profile" label, and that is how `remove` finds them; give a row a real portrait (or none) and it stops being a
sample. They are not public contacts. `npm run dev:local` already includes them; run it against production the
same way as the CRM script above (swap the script name).

```bash
node scripts/sample-profiles.js status   # count the sample profiles
node scripts/sample-profiles.js load     # add them; refuses if they are already there
node scripts/sample-profiles.js remove   # delete them again
```

### Presentation sample (stories, businesses, financial reports)

`scripts/presentation-sample.js` (same `status` / `load` / `remove` commands) fills the public site for a client
demo with real database rows, all invented and clearly marked:

- 4 branded sample businesses (Buala Gold Coconut Oil, Gizo Timberworks, Honiara Stitch Studio, Noro Sun-Dried
  Fish) with approved monthly reports. Logos are `public/assets/businesses/<slug>.svg`; the description holds a
  tagline line, the story and a "Products:" line. Other "[Sample]"/"[Demo]" businesses are hidden while it is
  loaded, and `remove` publishes them again.
- 6 published stories (two per pillar), each with a fictional "(sample)" consent and a free Unsplash stock photo
  (`scripts/sample-photos/`, credits in `CREDITS.md`). Photos are uploaded to the photo storage (S3 on AWS) and
  only shown through the `photo_publishable` view, like field photos.
- Yearly spending for 2025 and 2026 (USD) for the financial reports dashboard. `load` refuses if real spending
  already exists for those years.
- 4 fictional named contacts for the Contact page (`name.sample@example.org` emails; staff group, so not on About).
- The six fictional About-page profiles (`scripts/sample-profiles.js`) if they are not there yet.

Run `status` first. On the live site, run it on the Beanstalk server like the CRM script above (swap the script
name), after the code that contains it is deployed.

```bash
node scripts/presentation-sample.js status   # count what is there
node scripts/presentation-sample.js load     # add everything; refuses if it is already loaded
node scripts/presentation-sample.js remove   # undo everything (profiles: scripts/sample-profiles.js remove)
```

### Demo extras (financial documents, email history, one sync conflict, AI triage)

`scripts/demo-extras.js` fills the last empty screens for a client demo. Run `crm-sample.js` and `field-sample.js`
(or `presentation-sample.js`) first. Everything is invented and labelled sample; nothing is emailed and no staff
accounts are created. It runs as the app login (`srac_app`), which can write every table it touches.

- 15 published sample documents on `/financial-reports` (titles end "(sample)"; all point to one placeholder PDF,
  `public/assets/sample-docs/sample-document.pdf`).
- One logged staff reply (plus its note) on 7 sample inquiries, so the CRM inquiry page has email history.
- One undecided sync conflict on a sample field entry, so `/admin/conflicts` and the compare screen show an item.
- `triage`: runs the app's own AI triage on sample inquiries that have none (keyword rules when AI is off).

```bash
node scripts/demo-extras.js status   # count what is there
node scripts/demo-extras.js load     # documents, email history, conflict; refuses if already loaded
node scripts/demo-extras.js triage   # AI triage on sample inquiries (live: uses the configured provider and its daily cap)
node scripts/demo-extras.js remove   # delete exactly what load and triage added
```

On the live site, ask Charlie first and run it on the Beanstalk server like the CRM script above (swap the script name).

## Field app (offline-first PWA at /field)

Field staff record visits, numbers, GPS and photos on a phone with poor internet. It is plain
JavaScript (no framework) served by the same app. Source: `src/field/static/` (screens, IndexedDB,
GPS, photo resizing, sync), `src/field/sw.js` (service worker), `src/routes/field.js` (API),
`src/services/fieldEntries.js`, `src/validation/fieldEntry.js`, `src/services/photoStorage.js`.

- **Offline:** the service worker keeps the app files and the page after the first online visit.
  Entries, photos and consent are saved in the phone's IndexedDB as the worker types. The list of
  projects, entry types and numbers comes from `GET /field/api/lookups` and is cached on the phone.
- **Sync (no lost or duplicated entries):** each entry has a `client_uuid` and each photo a
  `photo_uuid` made on the phone. `POST /field/api/entries` saves the entry, its numbers, photo
  records and consent records in ONE transaction and answers the same way if it is repeated.
  `PUT /field/api/photos/:photo_uuid` uploads one whole photo (WebP or JPEG, max 3 MB, checked by its
  first bytes), after its entry is confirmed. The phone deletes its full-size photo only after the
  server confirms it, and keeps a ~10 KB thumbnail. It sends on app open, when the connection returns,
  on the "Send now" button and on a timer (2 s, 4 s ... 5 min while failing, every 30 s otherwise).
- **Conflicts (F-06, server half):** an entry sent with a `base_version` older than the server's `version_no` is kept as an `entry_version` row with `is_conflict = true` (once, never overwriting). The phone does not edit sent entries yet, so nothing sends `base_version` today.
- **Photos:** resized on the phone to at most 2560 px WebP (JPEG if the browser cannot make WebP),
  and squeezed to at most 900 KB so an upload finishes on slow 3G (`MAX_BYTES` in `photo.js`).
  Size limits: phone 900 KB < app 3 MB (`MAX_PHOTO_BYTES`) <= nginx 4 MB
  (`.platform/nginx/conf.d/upload-size.conf`; Beanstalk's nginx refuses anything over 1 MB without it).
  `tests/field-upload-limits.test.js` keeps the three in that order.
  A photo with people needs a consent record per person (guardian name and relationship for under 18).
  Photos are stored in S3 (`PHOTOS_BUCKET`, AES-256, key `field/<yyyy>/<mm>/<photo_uuid>.webp`).
- **Who:** `recorded_by_user_id` always comes from the signed-in user, never from the phone.
  Until the login is merged, `src/middleware/fieldGuard.js` is a fail-closed placeholder (nobody gets in).
  `createApp` takes `fieldGuards` to swap in the real `requireRole`.
- **CSRF:** API writes need the header `X-Requested-With: srca-field` and a JSON/image body, and are
  refused if the browser says the request is cross-site. A page on another site cannot add that header
  (no CORS is enabled). We did not use the form token of `/inquire` because it would expire while a phone is offline.
- **Size budget (F-07):** `tests/field-shell.test.js` measures the first load (page, CSS, scripts,
  manifest, icons, compressed) and fails over 150 KB (the project limit is 1 MB). It is about 27 KB.
- **Try it by hand:** [`docs/field-offline-test.md`](docs/field-offline-test.md) is the offline acceptance test checklist.

## How the database is set up

The app **never** creates or changes tables (the `srac_app` login can't). Someone with the
`srac_admin` login applies `db/schema.sql` and `db/seed.sql` separately; full steps are in
[`db/README.md`](db/README.md).

## Tests

```bash
npm test
```

Runs the app tests with `node:test` and `supertest`. They start a real PostgreSQL 18 (the
`embedded-postgres` package) in a temporary folder, create the same roles as production, apply
`db/schema.sql` and `db/seed.sql`, and connect as the limited `srac_app` role. It takes well
under a minute. The old hosting test page has its own test: `node --test infra/test-app/server.test.js`.

### AI triage accuracy test

`scripts/triage-eval-set.json` holds 40 invented inquiries (every type, every pillar, spam, and edge
cases such as a wrong form type, prompt injection and a Pijin message) with the answer staff should
choose. `scripts/triage-eval.js` runs each one through the real triage code on a throwaway database
and prints accuracy per field plus every miss:

```bash
node scripts/triage-eval.js --out triage-results                       # keyword rules, no AWS
AWS_PROFILE=intex node scripts/triage-eval.js --provider bedrock --out triage-results   # real model
```

The Bedrock run makes about 40 model calls (a few cents) and needs credentials allowed to call
Bedrock in us-east-2. Like `npm test`, it must not run as root. It is not part of `npm test`.

## Health checks

- `GET /health/live`: 200 whenever the app is running.
- `GET /health/ready`: 200 only when the app **and** the database work (503 otherwise). The answer
  is cached for 5 seconds. The AWS load balancer uses this one.

## Deploy flow

1. Make a feature branch, commit, and open a pull request. GitHub runs the **Tests** workflow
   (`npm ci` + `npm test` + template checks).
2. After review, merge to `main`.
3. The **Deploy** workflow re-runs the tests, then waits for someone to approve the `production`
   environment in GitHub.
4. After approval, it packages the files saved in Git (`git archive HEAD`, so no stray `.env` or
   `node_modules`), releases them to Elastic Beanstalk (which runs `npm install` and `node server.js`
   from the `Procfile`), and checks `/health/ready` on the live site.

Changes to `*.md` files, `infra/*.yaml` and `infra/sql/` don't trigger an app release.
Before a release that adds a new required setting (like `SESSION_SECRET`), add it to the Beanstalk
environment first, or the new version will refuse to start and Beanstalk keeps the old one.

## Where things are

```
server.js, app.js     start the server / build the Express app
src/config            reads and checks settings
src/db                database connection (Knex)
src/routes            health, public pages, inquiry form
src/middleware        security helpers (form token, rate limit, error pages, logging)
src/services          database work, email (email.js, emailTemplates.js, mailer.js)
src/validation        form rules
src/views, public     pages, styles, small script, fonts and images
db/                   schema.sql, seed.sql, demo-seed.sql, RDS certificate bundle
scripts/              dev-local.js, dev-code.js, create-admin.js, create-grader-accounts.js, crm-sample.js, field-sample.js
tests/                automated tests
infra/                AWS templates and the old hosting test page
.platform/nginx/      Beanstalk nginx settings added to the server (upload size limit)
brand/                SR&C logo files (see "Logo files" below)
```

## Logo files

The Solomon Rise & Care Association logos are in [`brand/`](brand/README.txt), copied from the team's
SRCA Brand Kit:

- `brand/SVG/`, `brand/PNG/`, `brand/PDF/`: the full logo and the compact icon, each in color, color on
  dark, black and white (`SRCA-full-color.svg`, `SRCA-icon-white.png`, ...)
- `brand/web-icons/`: favicon (`favicon.ico`, 16 and 32 px) and 192 / 512 px app icons
- `brand/SRCA-Brand-Guide.pdf`: colors, fonts and how to use the logos

The website itself serves its own copies from `public/assets/` (`brand-full-color.svg`,
`brand-icon-color.svg`, `SRCA-icon-color-dark.svg`), and the field app's icons are in
`src/field/static/`. SR&C owns the logo artwork (see `brand/README.txt`).

## Code comments

Every file we wrote starts with a comment that says what it does and why, and the longer files have
inline comments at the important steps. Comment styles: `//` in JavaScript, `<%# ... %>` in EJS views
(EJS comments never reach the browser), `/* */` in CSS, `--` in SQL and `#` in YAML / nginx files.

A few files can't hold comments or aren't ours, so they are explained here instead:

| File | What it is |
|---|---|
| `package.json` | Node.js project file: app name, the npm scripts (`npm run dev:local`, `npm test` ...), Node 24 requirement and the packages we use (Express, EJS, Knex + pg, bcryptjs, otplib, ...). JSON has no comment syntax. |
| `package-lock.json` | Generated by npm. Pins the exact version of every package so every computer and AWS install the same code. Never edited by hand. |
| `Procfile` | One line, `web: node server.js`: tells Elastic Beanstalk how to start the app. |
| `.env.example` | Template for local settings (see "Settings" above). The real `.env` is never committed. |
| `db/certs/rds-us-east-2-bundle.pem` | Amazon's public certificate bundle, used to verify the encrypted database connection. |
| `public/assets/*`, `brand/*`, `src/field/static/*.png` | Images, fonts and logos (not code). |
| `public/vendor/leaflet-1.9.4/` | Leaflet 1.9.4, the open-source map library behind the public impact map (`public/js/impact-map.js`). Third-party code kept unchanged with its own licence (`LICENSE.txt`), so we don't add comments to it. |
| `node_modules/` | Downloaded packages (not in the zip; `npm ci` recreates it). |

