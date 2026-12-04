# Roles and test accounts for the presentation

The app has four staff roles. The server enforces them (`requireRole()` and `role.can_publish` in
`src/middleware/auth.js`). The same table is shown in the app under **Staff & access** and **Help**
(`src/views/partials/role-guide.ejs`).

| Role | Who it is for | Can do | Cannot do | After sign in |
|---|---|---|---|---|
| **Administrator** (`admin`) | SR&C leadership, whoever runs the site | Everything Staff can, plus the Site editor (page text, Business manager, Form editor; a second admin approves each draft), all staff accounts and roles, invite emails (one-time "choose your password" links) and password / two-step resets, activity log, inquiry CSV export, correcting field entries, settling sync conflicts | Approving their own site draft | CRM (`/admin`) |
| **Staff** (`editor`; shown as "Staff" in the app) | Office staff, program managers | Approve or send back field reports, answer and assign inquiries, add and publish programs and stories, upload accountability documents, record or withdraw consent, add Viewer or Field accounts, use the field app | Site editor, Admin accounts, activity log, CSV export | CRM (`/admin`) |
| **Viewer** (`viewer`) | Board members, partners, donors | Read everything in the CRM | Change, approve or publish anything, use the field app | CRM (`/admin`) |
| **Field staff** (`field`) | Workers in villages and businesses | Field app (works offline): visits, people served, business numbers with GPS and photos, fix reports sent back | Open the CRM | Field app (`/field`) |

Sign-in routing: field staff always go to the field app (even through an old `/admin` link);
everyone else goes to the CRM. In the CRM, **Field app** opens in a new browser tab so the CRM stays open.

## Test accounts for the presentation

Use the grader script. It makes one login per role with two-step sign in already set up:

```bash
# same DB_* settings and the SAME MFA_ENCRYPTION_KEY (or SESSION_SECRET) as the running app
node scripts/create-grader-accounts.js
```

For the TAs and judges we run it with `--no-mfa` (team decision D-069): the same 4 logins, password only,
no authenticator app needed. Only these 4 addresses can skip two-step sign in. Switch them off after grading with
`node scripts/create-grader-accounts.js --disable`.

Without `--no-mfa`, it creates or resets `grader-admin@srca.example`, `grader-editor@srca.example`,
`grader-viewer@srca.example` and `grader-field@srca.example`, and prints each MFA key **once**.
Add the keys to the presenters' authenticator apps before the presentation. Keep the password and
keys out of the repo, the slides and the chat; share them privately. Running the script again gives every
account a new password and keys, so only run it again after the presentation if a key was shown.

For local practice, `npm run dev:local` gives the same four demo logins against a local database
(see the README).

### Suggested demo order

1. **Field staff**: sign in and land straight in the field app. Record a visit with GPS and a photo.
2. **Editor**: sign in to the CRM. Approve that report in **Field reports** (Home shows it under "Needs your attention"). Click **Field app** (it
   opens in a new tab). Use **Add program**, and post a story under **Stories**, then **Publish live**.
3. **Viewer**: open **Program results** and click a card, for example *People served*, to drill down to
   the programs and reports behind it. Show that there are no edit buttons.
4. **Administrator**: **Staff & access** (the role table), the activity log, and the inquiry CSV export.
