# Admin guide for SR&C staff

Plain-language steps for the staff site at https://solomonrise.2-11.is404.net/admin. No technical
skill is needed. The short version of this guide is in the site itself under **Help & backups**
(`/admin/help`). Running the servers is covered in the [runbook](runbook.md).

Menu names below are the ones in the left-hand staff menu.

## 1. Signing in

- Use the small **Staff sign in** link at the bottom of any public page (or go to `/login`).
- **First time:** enter your email and password, then scan the QR code with an authenticator app
  (or type the key shown) and enter the 6-digit code. After that, every sign in needs your password
  **and** a fresh code from the app.
- Passwords need at least 12 characters. Change yours under **Change password**; this signs you out
  everywhere else.
- You are signed out after 30 minutes without activity, and after 12 hours in any case.
- **Lost your phone or authenticator app?** There are no recovery codes. Ask an admin to open
  **Staff & access** and click **Reset two-step**. You set it up again at your next sign in, and the
  reset is recorded. Keep at least two admins so someone can always do this.

## 2. Who can do what

| Role | Can do |
|---|---|
| Admin | Everything Staff can do, plus the **Site editor** (page text, Business manager, Form editor) and approving other admins' site drafts, all of **Staff & access** (any role, deactivate, reset two-step sign in or password), the **Activity log**, CSV export and correcting field reports |
| Staff (`editor`) | Review field reports, work inquiries, save drafts and publish stories and programs, upload accountability documents, record and withdraw consent, and add Viewer or Field accounts (only those two roles) |
| Viewer | Look at everything above, but not change, approve or publish anything |
| Field | Use the field app (`/field`) to send reports from a phone; nothing else |

The server checks every action, so hiding a button is not the only protection. A role change takes
effect on the person's next click.

## 3. Reviewing field reports

Field staff record visits on their phones. The app works without signal and sends reports when a
connection returns. Each report arrives as **Pending**.

1. Open **Reports → Field reports**. The **Pending** tab lists the oldest report first.

   ![Review queue with the Pending tab open](images/admin-guide/review-queue.jpg)

2. Open a report. Check the project, date, numbers, note, place (there is a map link when the phone
   had GPS) and photos.
3. Under **Decide**, choose one:
   - **Approve**: the report now counts toward the public numbers.
   - **Request changes**: write a note saying what to fix. The note is required. The field worker sees
     it on their phone, can fix the report there and send it again; it comes back as **Pending**.

   ![The Decide box with a note field and the Approve and Request changes buttons](images/admin-guide/review-decide.jpg)

Things to know:

- **Only approved reports feed public numbers.** Nobody types the public totals in.
- You cannot approve a report while some of its photos are still on the phone. Wait until they arrive,
  so every photo is looked at before anything goes public.
- A photo that shows people only becomes public when its report is approved **and** everyone in it has
  consent on record. The report page warns you when consent is missing or withdrawn.
- If someone else reviewed or changed the report while you had it open, the site asks you to look again
  rather than overwriting their decision.
- **Field reports → All** lists every report, with filters for status, pillar, project and date.
- Admins can correct a report with **Edit** at the top of the report page. The old values are kept, and the report goes back
  to **Pending** so a changed number is reviewed again.

## 4. Publishing website text, stories and programs

There are two tools. The **Site editor** (admins only) changes the text and pictures on the public
pages themselves. **Stories** and **Programs** (Staff and admins) hold the stories and the business
and program profiles.

### Site editor (admins): edit a public page in place, with a second approval

1. Open **Site editor** and choose the page (Home, About, Get involved, Contact, Our businesses,
   Impact map, Stories, Yearly financial reports, Project board, Inquiry form, Privacy, Accessibility,
   or the Footer). The real page opens in edit mode; only that page's text can be changed.
2. Click any outlined text and type. Use `**bold**` for bold and `[words](https://...)` for a link.
   Background pictures can be replaced (they are saved as WebP). Click **Save draft**. Nothing on the
   public site changes yet.
3. Click **Done editing: review and publish** in the editor bar. It opens that page's review screen,
   which shows every change (live text vs draft). Click **Publish now** to put it live in one step, or
   **Submit for review**, then **Approve and publish** (it goes live) or **Send back** with a note.
   **History** on the same screen lists every published version: **Restore vN** copies an earlier
   version into a new draft, and **Restore the original text** undoes every edit. A restore is a draft
   too, so publish it to change the live page.
   For now one admin can do both steps. The two-admin rule (the person who submitted a draft cannot
   approve it) is built in and comes back on when the server setting `SITE_REQUIRE_SECOND_ADMIN=1` is set. **Throw away this draft** deletes a draft. The same setting covers **business page deletion**: while it is off, the admin who asked to delete a business page can also approve the deletion.
4. **Business manager** (under Site editor) edits each business page. Deleting a business page is a
   request that another admin reviews before it happens.
5. **Form editor** (under Site editor) changes the inquiry form: add your own questions (short text,
   long text or yes/no, required or optional) and drag or resize them to arrange the layout. Answers
   to your questions show on the inquiry page in **Inquiries**. Form changes go through the same
   draft and approval steps.

### Stories and programs (Staff and admins): drafts and version history

- **Save draft** keeps your text without changing the public site.
- **Publish live** puts the draft on the public site.
- **Version history** lists every save with who and when. **Restore to draft** copies an old version
  back into the draft; you still need to publish it.
- **Unpublish** takes an item off the public site.
- New stories and programs start hidden. Nothing is public until someone publishes it.
- A story shows on the stories page of the **pillar** you choose (Education, Basic needs or Jobs).
- **Photos from field reports:** tick one or more photos from approved field reports. Ticking a photo
  also ticks the consent record of each person in it, and the server adds them again when you save.
  Only photos that can be shown publicly (approved report, consent on file) are listed.
- Delete, Unpublish, Withdraw consent and Deactivate ask **Are you sure?** before anything happens.
- Every save, publish and restore is recorded in the activity log.

Where: **Stories** and **Programs** in the staff menu; other lists under **Records & lists**.

**Adding a photo to a story or business:** open the story (or the business, in Programs or the
Business manager) with **Edit**, type a short description of the photo (alt text), then choose a
JPG, PNG or WebP photo in the **Story photo** / **Business photo** box. Your browser shrinks it before
sending. Unlike text, the photo goes live straight away (once the story or business is published), so
only Staff and admins with publish rights see the box. **Remove photo** takes it off. For stories,
only upload photos of people who have an active consent record.

### Accountability documents (yearly financial reports page)

- Open **Records & lists > Accountability documents**, add or edit a row, and click **Choose PDF to
  upload** (Staff and admins, PDF only, up to 20 MB). Tick **Published** when it is ready; until then
  only signed-in staff can open it.
- The public **Yearly financial reports** page lists each published document with a **Download** link,
  and **Download all <year> documents (ZIP)** bundles that year's files. The same ZIP button is on the
  staff **Financial reports** page, for attaching to a donor reply.

![Editing the home page highlight: the draft form, Save draft and the version history](images/admin-guide/publish-draft.jpg)

## 5. Inquiries (the CRM)

Every message sent through the public contact form appears under **Inquiries**.

- **Filter** by status, type, pillar, owner, or **overdue** (no reply after 5 business days).
- **Assign an owner**; they get an email telling them.
- Add **internal notes** and **extra contacts** for the person or organization.
- **Move the status** through New, Contacted, In conversation, Partner/Donor and Closed.
- **Export CSV** (admins only), next to **Filter**. It exports the list as filtered. Every export is
  recorded in the activity log.
- **Reply** from the inquiry page. Replies come back to the team's shared address.

![Inquiries list with filters and status labels (sample data)](images/admin-guide/inquiries.jpg)

### AI suggestions

- New inquiries get a labeled suggestion for type, pillar, likely value, spam and owner. Click
  **Accept**, or open **Change**, correct it and click **Apply my changes**. Corrections are recorded
  so the team can measure how often the suggestions are right.
- Suspected spam is kept and flagged, never deleted. If a real person was flagged by mistake, open
  **Change**, untick **This is spam** and click **Apply my changes**.
- **Generate draft reply** puts a suggested reply in the reply box. Read and edit it. **Nothing is
  emailed until a person clicks Send reply.**
- If the AI service is off or busy, the site shows labeled keyword-based suggestions and a simple
  template reply instead. Inquiries are never blocked.

### Email right now

Email reaches any address. The site sends through the team's Gmail account (an app password set on
the server), and falls back to Amazon SES when that is not set. Amazon SES alone is still in test
mode (verified addresses only). Before real use, SR&C should send from its own domain with SPF,
DKIM and DMARC; see the runbook, section 7. Confirmation emails can land in spam (BYU mail does
this), so tell people to check.

## 6. Photo consent

- A photo with people needs a consent record for each person. For anyone under 18, the record needs a
  guardian's name.
- **To withdraw consent:** open **Photo consent**, search the person's name, and click **Withdraw**.
  Photos and stories linked to that consent leave the public site straight away, and the withdrawal
  is recorded.
- **Photo consent** is also where paper or verbal consent is recorded (**Record new consent**).

![Photo consent page with the name search and Record new consent](images/admin-guide/consent.jpg)

## 7. Adding a field worker (admins)

1. Open **Staff & access**. Under **Add a user**, fill in first name, last name and email, set
   **Role** to **field**, and click **Create user**.

   ![Add a user form on Staff & access with the role set to field](images/admin-guide/add-user.jpg)

2. The page says **Invite sent to (their email)**. Nobody sees a password: the worker gets an email
   with a one-time **Choose your password** link (it works once and expires in 72 hours). If email
   is off or the email failed, the page shows the link **once** instead: copy it and send it to the
   worker privately (in person or a direct message, not a group chat).
3. If the link expired or got lost, click **Resend invite** on their row (admins only). It emails
   a fresh link, with the same "show it once" fallback.
4. With signal, the worker opens the link on their phone (Chrome), chooses a password (12+
   characters), then signs in at `/field` and sets up two-step sign in with an authenticator app
   on that phone. They land straight in the field app.
5. They wait until the app says "Hello, (their name)". This saves the app and the project list on
   the phone so it works without signal. Optional: tap **Install app** on the home screen of the
   app (or Chrome menu, **Add to Home screen**).

**What field workers see (updated 12-04):**
- Reports saved without signal say **Saved on phone, waiting to send**. They send by themselves as
  soon as the connection is back (within about 10 seconds while the app is open; in Chrome on
  Android also after the app is closed). **Send now** forces a try. A bar shows "Sending 3 of 10".
- A report still waiting on the phone has **Edit**. A sent report that is **Waiting for review**
  has **Edit and resend**; one marked **Needs update** has **Fix and resend**. Approved reports
  cannot be changed from the phone; the office edits those.
- GPS is slow in airplane mode or indoors (no network help). After 15 seconds the app uses the
  project's place; **Try GPS again** outside waits 45 seconds.
- Photos are made smaller on the phone (about 0.2 to 0.9 MB each, depending on how detailed the
  picture is); each photo shows how big it was before.

**New temporary password** on a row still works for someone who can't get email: it shows a
password once, which you give them privately; they change it at `/account/password`.

To find someone quickly, use the **Search** box above the list (part of a name or email) and the
**Role** and **Status** filters. The search stays in place after you click an action on a row.

When someone leaves, click **Deactivate** on their row. Reports they already sent stay. Every step
above is recorded in the **Activity log** (invite emails are logged as sent / skipped / failed,
never with the address or the link).

## 8. Where the public numbers come from

- The numbers on the home and pillar pages are calculated from **approved** field reports, each shown
  with an "as of" date.
- **For now the live site uses clearly labeled SAMPLE data**: field reports and programs marked
  "(sample)", sample inquiries from `name+sample@example.com` addresses, fictional profiles on
  the About page, and sample accountability PDFs with a "SAMPLE DOCUMENT" band on every page. They must be removed before real use; see the runbook,
  [Removing the sample data](runbook.md#9-removing-the-sample-data).
