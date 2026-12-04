# Database scripts

PostgreSQL 18. The design comes from the database team's workbook (`Final-SRCA-database-fields.xlsx`,
tabs *Schema Summary*, *Field List*, *Lookups* and the notes on *3NF w IDs*).

| File | What it does |
|---|---|
| `schema.sql` | 54 tables, constraints, indexes, the `photo_publishable` view and the `session` table |
| `seed.sql` | Lookup values (pillars, inquiry types, statuses, countries, provinces, roles...). No people. |
| `migrations/002-inquiry-custom-answers.sql` | Adds JSONB answer snapshots to inquiry records. |
| `migrations/001-financial-disclosures.sql` | Upgrades existing document tables to support annual filings and standing public records. |
| `certs/rds-us-east-2-bundle.pem` | Public AWS RDS certificate bundle. The app uses it to verify the database. Not a secret. |

## Who runs what

| Login | Used for |
|---|---|
| `srac_admin` | Setup and repairs only (it is the RDS admin). Runs these scripts. |
| `srac_owner` | Owns the tables. It can't sign in; `schema.sql` switches to it for you. |
| `srac_app` | The website. It can only `SELECT`, `INSERT`, `UPDATE` and `DELETE`. **It can't create, change or drop tables**, so the app never runs migrations at start-up. |

## Order (a new, empty `srac` database)

1. `infra/sql/01-roles.sql` as `srac_admin` (creates `srac_owner` and `srac_app`; set the `srac_app` password separately).
2. `db/schema.sql` as `srac_admin`. Its first lines run `CREATE EXTENSION pg_trgm` (needs `srac_admin`),
   then it runs `SET ROLE srac_owner` for you, so every table is owned by `srac_owner` and `srac_app`
   automatically gets its rights from the default privileges in step 1.
3. Apply `db/migrations/*.sql` in numeric order, then run `db/seed.sql` as `srac_admin`.

```bash
psql "host=... dbname=srac user=srac_admin sslmode=verify-full sslrootcert=db/certs/rds-us-east-2-bundle.pem" -f db/schema.sql
psql "host=... dbname=srac user=srac_admin sslmode=verify-full sslrootcert=db/certs/rds-us-east-2-bundle.pem" -f db/seed.sql
```

Both files can be run again safely: they use `IF NOT EXISTS`, `CREATE OR REPLACE` and
`ON CONFLICT DO NOTHING`, and nothing is ever dropped. Editing an existing table needs a new
migration file (it isn't done by editing `schema.sql`). On a laptop database with no `srac_owner`
role, the role switch is skipped.

## Financial disclosure upgrade for an existing database

Before deploying the public disclosure dashboard to an existing database, run
`db/migrations/001-financial-disclosures.sql` and then `db/seed.sql` as `srac_admin`.
This preserves existing reports and spending rows. The seed adds document types without adding
any filings, reports, or financial figures.

Staff choose a `doc_type` in **Accountability Documents**. Annual returns and financial statements
require `document.period_year`. A standing disclosure leaves that field blank and appears for
every selected year. The dashboard serves only published links. It keeps all published years so
staff can retain the applicable filing history, including original and amended returns. Post the
reviewed public copies, including schedules and supporting records required for disclosure. Use
the inquiry inbox to handle requests for copies. The charts read only aggregate `spending` rows.

## Inquiry form upgrade

Run `db/migrations/002-inquiry-custom-answers.sql` as `srac_admin` before publishing any custom
inquiry questions. The migration adds one column and keeps existing inquiries. Each answer stores
the question wording at submission. The local setup and test scripts apply the migration automatically.

## Choices the workbook left open

- **Column list:** based on the Schema Summary, with the financial disclosure upgrade documented above.
- **Lookup ids** are assigned by the database; the app finds them by name (`status_name = 'New'`).
- **Contact status** starts as `New` and is never changed by the public form.
- **`organization`:** one row per name ignoring case (an added unique index on `lower(org_name)`), and
  `org_type_id` is NOT NULL, so the inquiry form infers it from the inquiry type (University,
  Business, Funder -> Foundation, everything else -> Other).
- **`country`:** the seed adds a short list including an "Other" row (`ZZ`) for countries not listed.
- **`audit_log.user_id`** may be NULL (failed logins, system actions). `srac_app` can add audit
  rows but not change or delete them.
- **`photo.shows_people` defaults to true** (fail closed: the photo then needs consent).
- **Not enforced in the database** because they need another table or the current date:
  "entry_date is not in the future", "application_score <= max_points", "review_note required when
  the status is Needs update". The app checks them.
- **Views:** only `photo_publishable` is built. The headline-results, people-employed, progress and
  5-day-overdue views have no agreed names yet.
