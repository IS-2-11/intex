# AWS setup

Three CloudFormation templates create SR&C's AWS setup. We split them up so that, for example, an
app hosting change doesn't have to update the database stack.

| Order | Template | Stack name | What it creates |
|---|---|---|---|
| 1 | `01-network.yaml` | `srac-prod-network` | Network across 2 zones, firewalls and an S3 endpoint, with no NAT gateway |
| 2 | `02-database.yaml` | `srac-prod-database` | Private, encrypted RDS PostgreSQL 18, with separate admin and app logins |
| 3 | `03-app.yaml` | `srac-prod-app` | Beanstalk on Node.js 24, a load balancer, 1-2 ARM servers and limited permissions |

```
Internet -> load balancer (public, 2 zones) -> app server (port 80) -> PostgreSQL (private, port 5432)
```

Each firewall only accepts traffic from the step before it. App servers have public IPs so they
can reach the internet without a NAT gateway, but only the load balancer can connect to them.

The live site is https://solomonrise.2-11.is404.net. HTTP from any address redirects there.
`test-app/` is a temporary test page that doesn't save data, so don't use it to collect logins or
personal information.

## Before creating the stacks

The templates don't change these account settings. Turn them on first:

1. **S3:** block all public access for the whole AWS account. Beanstalk creates its own bucket, so
   check that all 4 public access blocks are on for that bucket too.
2. **EC2:** turn on "EBS encryption by default" in your region. Beanstalk doesn't have its own
   setting for encrypting server disks. Servers that are already running must be replaced.

Also choose your budget alerts. An AWS project spend limit doesn't count credits, and reaching it
**stops the whole project, including the live site**.

## Create the stacks

1. Check each template with `cfn-lint`. Create a change set (preview) for its stack, and read it
   before running it.
2. Create the stacks in order. If you change a stack's name, update the `NetworkStackName` and
   `DatabaseStackName` settings that refer to it. The network's address range can't overlap any
   network you plan to connect it to.
3. Before creating stack 3, put the app's files in a ZIP, with `package.json` and `Procfile` at
   the top level. Upload it to Beanstalk's bucket in the same region. Enter its location in
   `SourceBucket` and `SourceKey`. Choose a `CnamePrefix` that's available. Stack 3 creates IAM
   roles, so it needs `CAPABILITY_IAM`.
4. Turn on deletion protection for each stack. The database also has its own.
5. Create the database roles with `sql/01-roles.sql`. **Creating the secret doesn't create the
   login.** Run the file as `srac_admin`, then set the `srac_app` password to match its secret.
   Send PostgreSQL only an encrypted password (a SCRAM verifier), not the real password.
   Connect through Session Manager. Never open port 5432 to the internet, and don't put the
   password in commands, logs or files.
6. Create tables as `srac_owner` so the app can use them: sign in as `srac_admin`, run
   `SET ROLE srac_owner;`, then run the schema SQL. Run `CREATE EXTENSION` commands before
   `SET ROLE`.

## Optional: AI triage and draft replies (stack 7)

The app can suggest an owner, type, pillar and spam flag for new inquiries, and write a draft reply
when a staff member clicks a button. It calls Amazon Bedrock (model `zai.glm-5`, Region
`us-east-2`, no cross-Region profiles). A person always accepts a suggestion and presses Send.

1. Check `07-ai.yaml` with `cfn-lint`. Create a change set and read it first. It needs
   `CAPABILITY_IAM`, and its only parameter that needs a value is `AppServerRoleName` (the same
   role name used for stack 5). It adds one managed policy to that role and doesn't touch the app
   stack.
2. In the Bedrock console (selected Region), check that the model is available to the project.
3. In Beanstalk, set `AI_PROVIDER=bedrock`. Optional: `AI_MODEL_ID` (default `zai.glm-5`, keep it
   equal to the stack's `ModelId`) and `AI_DAILY_CAP` (default 200 model calls a day; past that,
   or if Bedrock fails or takes over 10 seconds, the app uses simple keyword rules). Do not set
   any access keys.
4. Leave `AI_PROVIDER` unset (off) or use `rules` to run without any AWS call. Setting changes
   restart the app servers, so do it outside busy hours.

## What the app needs

- Node.js 24, with packages that work on ARM (`arm64`)
- Listen on `PORT` (8080 on Beanstalk)
- `GET /health/ready`: 200 when the app and database work; otherwise 503. The load balancer uses
  this, so keep it fast and reuse each result for a few seconds.
- `GET /health/live`: 200 when the app is running, even if the database is down
- Beanstalk sets `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` and `DB_SSL`. The username
  and password come from Secrets Manager when a server starts.
- Encrypted database connections that check the RDS certificate. Never turn off certificate
  checks.

The test page only checks that its settings loaded, the database can be reached and encryption is
available. It doesn't log in or check the certificate.

## Updates and cleanup

- **App releases:** use Beanstalk. It starts an extra server before updating the others.
- **Stack updates:** always review a change set first. For `srac-prod-app`, stop if it would bring
  back an older app version. Automatic updates can also make live versions newer than the ones
  in the templates.
- **App password:** change it in PostgreSQL and its secret, then reload the app servers. AWS
  changes the admin password automatically. The app must never use the admin login.
- **HTTPS:** get an ACM certificate in the same region for a web address you control. Add its
  DNS validation record, and keep it for renewals. Point the address to the Beanstalk address
  with a CNAME. Add the certificate as `CertificateArn` and test HTTPS. Then turn on the
  redirect with `SiteHostName` and `HttpListenerArn` (the port 80 listener). Beanstalk doesn't
  manage the redirect rule. If Beanstalk replaces the load balancer or its HTTP listener,
  update `HttpListenerArn`.
- **Cleanup:** back up any data you need first. Turn off deletion protection, then delete the
  stacks in reverse order: app, database, network. CloudFormation keeps a final database
  snapshot, which may cost money. Check for leftover S3 files and snapshots.
