# Field app offline acceptance test (KR1: 0 lost, 0 duplicated)

Mirrors PLAN section 10.1. Do it on a real, cheap Android phone for the demo and record a short video.
Write the date, who did it and the result in `PROGRESS.md` (evidence).

## Before you start
- A field user can sign in on the phone (Chrome). Note how many entries that user already has
  (admin review list or "Sent to the office" on the phone).
- 10 photos on the phone: about half with people (you will need names), at least one of a child
  (needs guardian name and relationship). Real camera photos (3-5 MB) are best.

## Steps
1. **Online once.** Open `/field` and sign in. Wait until the app shows "Hello, <name>". This loads the
   projects and caches the app. Optional: Chrome menu > "Add to Home screen" (installs the app).
2. **Airplane mode ON.** Open the app again from the home screen icon or by reloading: it must open
   and show the red/orange "Offline" label and the banner.
3. **Make 10 entries**, each with 1 or 2 photos. Use a mix of kinds (Visit, People served, Business
   metrics). For photos with people: leave "People are in this photo" ticked, choose how they agreed,
   and write each name; for a child tick "under 18" and write the guardian.
   - Check: a photo with people but no name, or a child with no guardian, cannot be saved.
   - Check: the date cannot be in the future; numbers cannot be negative.
   - Each saved entry shows "Saved on phone, waiting to send"; the header counts them.
4. **Close and reopen the app (still offline).** All 10 entries are still listed. Also try: start an
   11th entry, close the browser tab half way, reopen: the draft is still there.
5. **Airplane mode OFF.** Within a few seconds the entries start sending ("Sending...", then "Sent").
   Tap "Send now" if you are impatient. Leave the app open until the header says "Nothing waiting".
6. **Check the server** (laptop; later in the admin review list, or ask the database owner for the counts):
   - exactly 10 new `field_entry` rows with the phone's `client_uuid`s, no duplicates
   - every photo row has `upload_status = 'uploaded'` and a file in the photo bucket
   - consent rows exist for the photos with people, `recorded_by_user_id` is the field user
7. **Variation (cut the network mid-upload):** make 3 entries with big photos offline, switch Airplane
   mode OFF, and as soon as it says "Sending photo 1 of 2" switch it ON again for 20 seconds, then OFF.
   Result must still be 3 entries and all photos uploaded, none twice.
8. **Duplicates check:** tap "Send now" a few more times after everything shows "Sent". Counts do not change.
9. **Other checks:** a sent entry appears under "Sent to the office" with "Waiting for review"; if an
   office reviewer marks one "Needs update", the phone shows their note after the next sync.

## Pass
All 10 (and the 3 from the variation) entries and all their photos on the server, 0 lost, 0 duplicated,
3 runs in a row.

## Automated parts
`npm test` covers the server side of this (same entry sent many times = one row, rollback, photo upload
idempotent, consent rules). The browser side (service worker, offline, outbox) was checked by hand with
Chrome and the DevTools offline switch. A Playwright version (PLAN `tests/e2e/offline-acceptance.spec.js`)
is not built yet.
