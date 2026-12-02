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
| `TRUST_PROXY_HOPS` | Proxies in front of the app. Defaults to 2 in production (load balancer + nginx) and 0 locally. |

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
