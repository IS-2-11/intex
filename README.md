# SR&C INTEX project (Team 2-11)

A website, admin site and offline-first field app for Solomon Rise & Care (SR&C), a nonprofit in
the Solomon Islands. Right now the app has the **public site**, the **inquiry form**
(saved to PostgreSQL) and **staff sign in** (password + authenticator app code, roles, user
admin, audit log). CRM screens and the field app come next.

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
| `MFA_ENCRYPTION_KEY` | Optional but recommended in production: 64 hex characters (32 bytes) that encrypt staff MFA secrets. Make one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. If unset, the key is derived from `SESSION_SECRET` (see below). |
| `TRUST_PROXY_HOPS` | Proxies in front of the app. Defaults to 2 in production (load balancer + nginx) and 0 locally. |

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
