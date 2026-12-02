# SR&C INTEX project (Team 2-11)

A website, admin site and offline-first field app for Solomon Rise & Care (SR&C), a nonprofit in
the Solomon Islands. Right now the app has the **public site** and the **inquiry form**
(saved to PostgreSQL). Admin, CRM screens, login and the field app come next.

- [`db/`](db/README.md): database schema (54 tables), lookup data and how to apply them
- [`infra/`](infra/README.md): AWS templates, setup guide and the old hosting test page

**This repository is public.** Never add passwords, keys, `.env` files, AWS account numbers, or
real data about SR&C's staff, donors or families. The plan and progress tracker live in the
team's OneDrive INTEX folder (`PLAN.md`, `PROGRESS.md`), not in this repository.

## Run it on your computer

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
| `PHOTOS_BUCKET` | Name of the private S3 bucket for field photos. The app uses the server's AWS role (no keys). **Without it, photo uploads in production answer 503**; in development they go to a local folder. |
| `PHOTOS_LOCAL_DIR` | Development only: folder for photos when there is no bucket (default `var/photos/`, ignored by Git). |
| `AWS_REGION` | Region of the photo bucket (defaults to `us-east-2`). |
| `TRUST_PROXY_HOPS` | Proxies in front of the app. Defaults to 2 in production (load balancer + nginx) and 0 locally. |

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
- **Photos:** resized on the phone to at most 2560 px WebP (JPEG if the browser cannot make WebP).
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
src/services          database work
src/validation        form rules
src/views, public     pages, styles, small script, fonts and images
db/                   schema.sql, seed.sql, RDS certificate bundle
tests/                automated tests
infra/                AWS templates and the old hosting test page
```
