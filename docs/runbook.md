# Runbook

For whoever runs the SR&C site. Staff instructions are in the [admin guide](admin-guide.md); setup,
settings and the code layout are in the [README](../README.md). AWS templates and how they were
created are in [`infra/README.md`](../infra/README.md).

**Never put a password, key, secret or AWS account number in this repository: it is public.**

Live site: https://solomonrise.2-11.is404.net (AWS us-east-2). Ask the AWS account owner before
changing anything in AWS.

Sections marked **Not yet tested** describe the intended steps but have not been tried end to end.
Test them before relying on them.

## 1. Deploying a change

1. Make a feature branch, commit, and open a pull request to `main`.
2. GitHub runs the `test` check (`npm ci`, `npm test` and template checks). `main` needs a pull
   request and a passing `test`.
3. Merge with a merge commit. The **Deploy** workflow runs the tests again and then waits.
4. Any teammate approves the GitHub `production` environment.
5. Elastic Beanstalk does a rolling deploy with an extra batch. The workflow waits until health is
   Green **and** this release is the one running, then checks `/health/ready`.

Rules:

- Changes to `*.md`, `infra/*.yaml` and `infra/sql/` alone don't start a release.
- Add any **new required setting** to the Beanstalk environment **before** releasing. Otherwise the new
  version refuses to start and Beanstalk keeps the old one.
- **After any update to the `srac-prod-app` stack, release the app again straight away.** A stack
  update puts the original test page back (team decision D-053).
- Database changes are not part of a deploy. Run SQL through Session Manager as `srac_admin`, with
  `SET ROLE srac_owner;` first (see [`db/README.md`](../db/README.md)). The database is only reachable
  from inside AWS.

### Rolling back (Not yet tested)

- **Option A:** in GitHub Actions, open the last good **Deploy** run and choose **Re-run all jobs**. It
  packages that run's commit again under a new version label, and needs the same `production` approval.
- **Option B:** revert the pull request on GitHub and merge the revert like any other change.
- **Option C:** in the Beanstalk console, **Application versions**, deploy an earlier version.
- A rollback only changes code. It does not undo database changes or remove data.

## 2. Checking health and logs

- `GET /health/live` returns 200 whenever the app process runs.
- `GET /health/ready` returns 200 only when the app **and** the database work (503 otherwise; the
  answer is cached for 5 seconds). The load balancer uses this one.
- Beanstalk console: environment `srac-prod-app-web` should be **Ready** and **Green** (Node.js 24,
  1-2 t4g.micro servers).
- Logs: Beanstalk, **Logs**, **Request logs** (last 100 lines or full logs). Streaming to CloudWatch is
  off on purpose (D-060). Request logs hold only method, path, status and time: no query strings, form
  text, cookies or IP addresses.
- The CloudWatch "Low" scale-in alarm showing **ALARM** is normal: it means there is no need for a
  second server.
- CloudFormation stacks, all protected from deletion: `srac-prod-network`, `srac-prod-database`,
  `srac-prod-app`, `srac-prod-deploy`, `srac-prod-storage`, `srac-prod-email` and `srac-prod-ai`.

## 3. Restoring the database

- RDS PostgreSQL 18 keeps 7 days of automated backups with point-in-time restore. The daily backup
  window is 08:00-08:30 UTC. Deletion protection is on.
- **Tested 2026-12-02:** a point-in-time restore into a temporary instance matched production (55
  tables, the 4 roles, data present). The temporary instance was then deleted.

To restore:

1. RDS console, **Restore to point in time**, into a **new** instance. Never overwrite the live one.
2. Put it in the same private subnets and security group as the live database. Wait for **Available**.
3. Through Session Manager, connect over TLS and check row counts against what you expect.
4. **Not yet tested:** point the app at the restored instance by changing `DB_HOST`. This is a setting
   change on the app, so release the app again afterwards (D-053). The exact steps for doing this
   without a stack update still need writing down.
5. Delete the temporary instance once you are finished with it.

Photos are not in the database. They live in the private S3 bucket `srac-prod-photos-<account-id>`,
which RDS backups do not cover. **Not yet checked:** whether S3 versioning is on for that bucket.

## 4. Rotating secrets

Secrets Manager holds four secrets: the app's database login, the RDS-managed admin login,
`SESSION_SECRET` and `MFA_ENCRYPTION_KEY`. Beanstalk loads the app's database login,
`SESSION_SECRET` and `MFA_ENCRYPTION_KEY` as secret environment properties.

- **`SESSION_SECRET`:** changing it signs everyone out and expires every open form. Safe but
  disruptive. If `MFA_ENCRYPTION_KEY` is not set, the MFA key is derived from `SESSION_SECRET`, and
  every user would then need an MFA reset.
- **`MFA_ENCRYPTION_KEY`:** changing it makes every stored MFA secret unreadable, so every user needs an
  admin MFA reset. Only rotate it if it leaked.
- **Database login (Not yet tested):** change the `srac_app` password in PostgreSQL and in its secret,
  then restart the app servers so they read it. Automatic rotation is not set up.
- Updating a secret in the app stack counts as an `srac-prod-app` stack update: release the app again
  (D-053).

## 5. Staff accounts

- Admins add people under **Staff & access** (`/admin/users`): choose a role, deactivate, reset
  passwords and two-step sign in.
- **First admin only:** `scripts/create-admin.js` asks for the password without showing it and refuses
  an email that already exists. Run it on the Beanstalk server through Session Manager with the app's
  own settings; see "Create the first admin" in the [README](../README.md).
- **Grader logins:** `scripts/create-grader-accounts.js` creates or resets one login per role with a
  pre-enrolled two-step key. See the README.

## 6. Turning AI off

- In production the AI is on by default (`AI_PROVIDER` defaults to `bedrock` when `NODE_ENV=production`).
  It uses GLM 5 on Amazon Bedrock in us-east-2. Logs hold token counts only.
- To turn it off, set the environment property `AI_PROVIDER` to `rules` (keyword rules only) or `off`.
  Beanstalk restarts the app.
- The app already falls back to labeled keyword rules after 200 AI calls a day (`AI_DAILY_CAP`), on an
  error, or after a 30-second timeout, so turning AI off never blocks inquiries.
- **Warning:** a setting changed in the Beanstalk console can be undone by the next `srac-prod-app`
  stack update. For a lasting change, put it in the stack template, then release the app again.
- **Hard stop:** remove the Bedrock policy from the app server role (stack `srac-prod-ai`). Ask the AWS
  account owner first.

## 7. If email is down

**How mail is sent:** if the Beanstalk environment properties `SMTP_USER` and `SMTP_PASS` are set
(a Gmail address and its app password, never committed), mail goes through Gmail SMTP and reaches any
address. If they are not set, mail goes through Amazon SES (stack `srac-prod-email`), which is still in
test mode (verified addresses only). After any `srac-prod-app` stack update, set `SMTP_USER` and
`SMTP_PASS` again on `srac-prod-app-web` as well as releasing the app (D-053, D-068). Long term, send
from SR&C's own domain through SES with SPF, DKIM and DMARC.

Email never blocks the site. Saving an inquiry or a reply only adds a row to an outbox
(`email_log`, status `queued`). A background sender sends it and marks it `sent`, `failed` or
`skipped`.

- **Signs:** on an inquiry page, **Email history** shows rows stuck at `queued`, or many `failed`.
  `skipped` is normal while Amazon's email test mode is on (only verified addresses get mail) or
  when email is switched off.
- A temporary Amazon SES error is retried after 1, 2, 4 and 8 minutes, then marked `failed`. The
  retry count is kept in memory, so restarting the app starts the count again. A timer also picks up
  anything still `queued` every 60 seconds.
- **Check:** Beanstalk logs for SES errors, and the SES console (stack `srac-prod-email`) for a
  paused account or a sending limit. Ask the AWS account owner before changing anything there.
- **To turn email off:** set `EMAIL_ENABLED` to `false`. New mail is then marked `skipped` instead
  of sent. The same warning as for AI applies: a console change can be undone by the next
  `srac-prod-app` stack update.
- **While it is down:** reply to urgent inquiries from the team's shared mailbox and log the reply as
  a note on the inquiry. Mail marked `failed` or `skipped` is not resent automatically.

If the AI is down, nothing needs doing: inquiries get labeled keyword suggestions and a template
reply instead (section 6).

## 8. If the AWS spend limit pauses the project

- **Signs:** sudden "Access Denied" errors on things that worked, or the whole site down. The project's
  $20 limit does not count credits; when it is reached everything pauses, including the site.
- Check AWS **Billing** (only project owners can change the limit). Raise the limit or wait for the next
  billing month, then check `/health/ready` and Beanstalk health. If the app stack was updated or
  resumed, release the app again (D-053).
- **To prevent it:** check Billing weekly, and turn AI off (section 6) if costs climb.

## 9. Removing the sample data

The live site has clearly labeled sample data so the screens have something to show. Remove it before
real use. **Get the AWS account owner's OK before loading or removing anything on the live database.**

| Script | What it adds | How rows are marked |
|---|---|---|
| `scripts/field-sample.js` | 6 programs and 22 field entries | "(sample)", "[Sample]", ids starting `5a5a5a5a-0000-4000-8000-` |
| `scripts/crm-sample.js` | Organizations, contacts, inquiries, notes | `name+sample@example.com` emails |
| `scripts/sample-profiles.js` | 6 fictional About-page profiles | `/assets/sample-portrait-N.webp` photos |
| `scripts/demo-extras.js` | 13 sample accountability PDFs (rows only; the PDFs are in `public/assets/sample-docs/`), logged staff replies on about 7 sample inquiries, one sync conflict, and AI triage on the sample inquiries (`triage` command) | document titles ending " (sample)" with a `/assets/sample-docs/` path; reply notes ending "(sample)"; the conflict's `data_snapshot.demo_extras` |
| `scripts/presentation-sample.js` | 4 branded businesses, 6 stories with stock photos and consents, 2025-2026 spending (and the profiles above if missing) | "[Sample]" descriptions, ids starting `5b5b5b5b-0000-4000-8000-`, photo ids starting `presentation-sample-`, "(sample)" consent names |

Each script takes `status`, `load` or `remove`, and `remove` only touches marked rows. Always run
`status` first. On the live site, run them on the Beanstalk server through Session Manager from
`/var/app/current` with the running app's settings; the one-line command is in the README under
"Sample CRM data".

The test inquiry from `i03-test@example.com` is grading evidence. Keep it until after grading (D-054),
then delete it with the AWS account owner's OK.

### Database changes (migrations)

Table changes after the first load live in `db/migrations/` and are applied by hand on the live
database **before** the deploy that needs them, with the AWS account owner's OK. Sign in as the RDS
master user `srac_admin` (its password is in Secrets Manager, secret `rds!db-...`), over TLS through
Session Manager, and run the file; each file switches to `srac_owner` itself so the tables keep the
right owner. Applied on live: `001-financial-disclosures.sql` and `002-inquiry-custom-answers.sql`
(both 12-03).

## 10. Photo upload limits

Phones shrink each photo to about 900 KB, the app accepts up to 3 MB, and nginx accepts up to 4 MB
(`.platform/nginx/conf.d/upload-size.conf`, D-063). If uploads fail with "The server did not accept a
photo", check that these three limits are still in that order.
