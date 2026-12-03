// SR&C field app: the screens. Everything the worker types is saved to IndexedDB as they type
// (a dead battery loses nothing); sync.js sends it when there is internet.
import * as db from "./db.js";
import * as sync from "./sync.js";
import { captureGps } from "./gps.js";
import { processImage } from "./photo.js";

const $ = (id) => document.getElementById(id);
const MAX_PHOTOS = 5;
const KEEP_SYNCED_DAYS = 14; // sent entries stay in the phone's list this long, then are tidied away
const STATUS = {
  draft: ["Draft", "✎"], queued: ["Saved on phone, waiting to send", "⏳"], syncing: ["Sending...", "⟳"],
  synced: ["Sent", "✓"], failed: ["Needs attention", "!"],
};

const app = { lookups: null, mine: [], entry: null, gpsRun: 0, gpsBusy: false, saveTimer: null, installPrompt: null };

// ------------------------------------------------------------------ small helpers
const todayLocal = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const nowIso = () => new Date().toISOString();
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids.filter((k) => k != null)); return n; };
const programOf = (id) => app.lookups?.programs.find((p) => p.program_id === id);
const typeOf = (id) => app.lookups?.entry_types.find((t) => t.entry_type_id === id);
const metricLabel = (m) => m.name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { t.hidden = true; }, 3500);
}

function newEntry() {
  return {
    client_uuid: crypto.randomUUID(), status: "draft", created_at: nowIso(), device_created_at: nowIso(), updated_at: nowIso(),
    program_id: null, entry_type_id: null, entry_date: todayLocal(), metrics: {}, note: "", location: null,
    photos: [], confirmed: false, error: "",
  };
}

// A fix for an entry the office marked "Needs update". It replaces the phone's old copy (same
// client_uuid), keeps the kind of entry and the place, and goes to the server's resubmit address.
async function startFix(r) {
  if (!app.lookups) return toast("Connect to the internet once so the app can load your projects.");
  const old = await db.get("entries", r.client_uuid);
  if (old?.mode === "fix" && old.base_version === r.version_no && old.status !== "synced") return openForm(old);
  if (old) for (const p of old.photos || []) await db.del("photos", p.photo_uuid);
  const metrics = {};
  for (const m of r.fix.metrics) metrics[m.metric_type_id] = String(m.value);
  openForm({
    client_uuid: r.client_uuid, mode: "fix", base_version: r.version_no, resubmit_id: crypto.randomUUID(), review_note: r.review_note || "",
    existing_photos: r.photos || 0, status: "draft", created_at: nowIso(), device_created_at: nowIso(), updated_at: nowIso(),
    program_id: r.fix.program_id, entry_type_id: r.fix.entry_type_id, entry_date: r.entry_date, metrics, note: r.fix.note || "",
    location: null, photos: [], confirmed: false, error: "",
  });
}

// The office wants changes and this phone has no fix for this version yet.
const canFix = (r, local) => Boolean(r?.fix) && !(local?.mode === "fix" && local.base_version === r.version_no);

// ------------------------------------------------------------------ top bar and banner
function renderNet() {
  const online = navigator.onLine;
  const pill = $("net");
  pill.textContent = online ? "Online" : "Offline";
  pill.className = `pill ${online ? "pill--online" : "pill--offline"}`;
  const b = $("banner");
  if (sync.state.authNeeded) {
    b.hidden = false;
    b.replaceChildren("Please sign in again to send your entries. Nothing is lost. ", el("a", { href: "/login?next=/field", textContent: "Sign in" }));
  } else if (!online) {
    b.hidden = false;
    b.textContent = "Offline. Reports stay on this phone until you reconnect.";
  } else b.hidden = true;
}

async function renderCounts() {
  const list = await db.all("entries");
  const waiting = list.filter((e) => ["queued", "syncing", "failed"].includes(e.status)).length;
  const drafts = list.filter((e) => e.status === "draft").length;
  const parts = [];
  parts.push(waiting ? `${waiting} waiting to send` : "Nothing waiting");
  if (drafts) parts.push(`${drafts} draft${drafts > 1 ? "s" : ""}`);
  $("counts").textContent = parts.join(" · ");
  const busy = sync.isRunning();
  $("sync-now").disabled = busy;
  $("sync-now").textContent = busy ? "Sending..." : "Send now";
}

// ------------------------------------------------------------------ home lists
function badge(status) {
  const [text, icon] = STATUS[status] || STATUS.draft;
  return el("span", { className: `badge badge--${status}` }, el("span", { ariaHidden: "true", textContent: `${icon} ` }), text);
}

function entryTitle(e) {
  const t = typeOf(e.entry_type_id)?.name || "New entry";
  const p = programOf(e.program_id)?.name;
  return p ? `${t} - ${p}` : t;
}

function localCard(e, serverRow) {
  const li = el("li", { className: "card" });
  li.append(el("p", { className: "card__title", textContent: (e.mode === "fix" ? "Fix: " : "") + entryTitle(e) }));
  const photos = e.photos.length ? ` · ${e.photos.length} photo${e.photos.length > 1 ? "s" : ""}` : "";
  li.append(el("p", { className: "card__meta", textContent: `${e.entry_date}${photos}` }));
  li.append(badge(e.status));
  if (e.status === "syncing" && e.progress) li.append(" ", el("span", { className: "hint", textContent: e.progress }));
  if (e.error && e.status !== "synced") li.append(el("p", { className: e.status === "failed" ? "err-text" : "hint", textContent: e.error }));
  if (serverRow) li.append(reviewBits(serverRow));
  const row = el("div", { className: "row" });
  if (canFix(serverRow, e)) row.append(fixButton(serverRow));
  if (e.status === "draft" || (e.status === "failed" && !e.confirmed)) {
    row.append(el("button", { type: "button", className: "btn btn--small", textContent: e.status === "draft" ? "Continue" : "Fix it", onclick: () => openForm(e) }));
  }
  if (e.status === "failed" && e.confirmed) {
    row.append(el("button", { type: "button", className: "btn btn--small", textContent: "Try again", onclick: async () => { e.status = "queued"; e.error = ""; await db.put("entries", e); renderAll(); sync.syncNow({ resetBackoff: true }); } }));
  }
  if (e.status === "draft" || (e.status === "failed" && !e.confirmed)) {
    row.append(el("button", { type: "button", className: "btn btn--small btn--danger", textContent: "Delete", onclick: () => removeEntry(e) }));
  }
  if (row.childElementCount) li.append(row);
  return li;
}

function fixButton(r) {
  return el("button", { type: "button", className: "btn btn--small", textContent: "Fix and resend", onclick: () => startFix(r) });
}

function reviewBits(r) {
  const box = el("div");
  const label = r.review_status === "Pending" ? "Waiting for review" : r.review_status === "Approved" ? "✓ Approved" : r.review_status === "Needs update" ? "! Needs update" : r.review_status;
  box.append(el("p", { className: "card__meta", textContent: `Office: ${label}` }));
  if (r.review_note) box.append(el("p", { className: "review-note", textContent: r.review_note }));
  return box;
}

async function renderHome() {
  const entries = (await db.all("entries")).sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
  const byUuid = new Map(app.mine.map((r) => [r.client_uuid, r]));
  const local = $("local-list");
  local.replaceChildren(...entries.map((e) => localCard(e, byUuid.get(e.client_uuid))));
  $("local-empty").hidden = entries.length > 0;
  const localIds = new Set(entries.map((e) => e.client_uuid));
  const others = app.mine.filter((r) => !localIds.has(r.client_uuid));
  $("server-list").replaceChildren(...others.map((r) => {
    const li = el("li", { className: "card" });
    li.append(el("p", { className: "card__title", textContent: `${r.entry_type} - ${r.program_name}` }), el("p", { className: "card__meta", textContent: r.entry_date + (r.photos ? ` · ${r.photos_uploaded} of ${r.photos} photos` : "") }), reviewBits(r));
    if (canFix(r, null)) li.append(el("div", { className: "row" }, fixButton(r)));
    return li;
  }));
  $("server-empty").hidden = others.length > 0;
  const u = app.lookups?.user;
  $("hello").textContent = u ? `Hello, ${u.first_name}.` : "";
}

async function renderAll() {
  renderNet();
  await Promise.all([renderCounts(), $("view-home").hidden ? null : renderHome()]);
}

async function removeEntry(e) {
  if (!confirm("Delete this entry from the phone? This cannot be undone.")) return;
  for (const p of e.photos) await db.del("photos", p.photo_uuid);
  await db.del("entries", e.client_uuid);
  renderAll();
}

// ------------------------------------------------------------------ the form
function show(view) {
  $("view-home").hidden = view !== "home";
  $("view-form").hidden = view !== "form";
  (view === "home" ? $("main") : $("form-h")).focus?.();
  scrollTo(0, 0);
}

async function persist() {
  clearTimeout(app.saveTimer);
  const e = app.entry;
  if (!e || (e.status === "draft" && isBlank(e))) return; // an untouched new entry is not worth keeping
  e.updated_at = nowIso();
  const t = typeOf(e.entry_type_id);
  e.allowed_metric_ids = t ? t.metric_type_ids : null;
  await db.put("entries", e);
  $("autosave").textContent = `Saved on this phone at ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`;
}
const touch = () => { clearTimeout(app.saveTimer); app.saveTimer = setTimeout(persist, 300); };

function isBlank(e) {
  return !e.program_id && !e.entry_type_id && !e.note && !e.photos.length && !Object.values(e.metrics).some((v) => v !== "");
}

async function openForm(e) {
  if (e.status === "failed") { e.status = "draft"; e.error = ""; } // fixing a rejected entry: back to a draft
  app.entry = e;
  const fixing = e.mode === "fix";
  $("form-h").textContent = fixing ? "Fix and resend" : e.status === "draft" && isBlank(e) ? "New field report" : "Field report";
  $("errors").hidden = true;
  $("fix-note").hidden = !fixing;
  $("fix-note-text").textContent = fixing ? (e.review_note || "No note from the office.") : "";
  $("gps-box").hidden = fixing;
  $("submit-btn").textContent = fixing ? "Resend to office" : "Submit report";
  $("photo-hint").textContent = fixing
    ? `You can add ${Math.max(0, MAX_PHOTOS - (e.existing_photos || 0))} more photo(s). They are made smaller on your phone to save data.`
    : "Up to 5 photos. They are made smaller on your phone to save data.";
  buildTypeChoices();
  for (const input of $("type-choices").querySelectorAll("input")) input.disabled = fixing;
  buildProgramSelect();
  $("date").max = todayLocal();
  $("date").value = e.entry_date;
  $("note").value = e.note || "";
  renderMetrics();
  renderPhotos();
  renderGps();
  show("form");
  await persist();
  if (!e.location && !fixing) startGps();
  else app.gpsBusy = false;
}

async function saveDraftExplicit() {
  clearTimeout(app.saveTimer);
  const e = app.entry;
  if (!e) return;
  e.note = $("note").value.trim();
  e.status = "draft";
  e.error = "";
  e.updated_at = nowIso();
  const t = typeOf(e.entry_type_id);
  e.allowed_metric_ids = t ? t.metric_type_ids : null;
  await db.put("entries", e);
  app.gpsRun++;
  app.gpsBusy = false;
  app.entry = null;
  show("home");
  toast("Draft saved on phone.");
  renderAll();
}

async function closeForm() {
  await persist();
  const e = app.entry;
  app.gpsRun++; // stop caring about a GPS answer that arrives later
  app.gpsBusy = false;
  if (e && isBlank(e) && e.status === "draft") await db.del("entries", e.client_uuid); // never keep an empty draft
  app.entry = null;
  show("home");
  renderAll();
}

function buildTypeChoices() {
  const box = $("type-choices");
  box.replaceChildren(...app.lookups.entry_types.map((t) => {
    const input = el("input", { type: "radio", name: "entry_type", value: String(t.entry_type_id), checked: app.entry.entry_type_id === t.entry_type_id });
    return el("label", { className: "choice" }, input, t.name);
  }));
}

function buildPillarSelect() {
  const sel = $("pillar");
  if (!sel) return;
  const pillars = app.lookups.pillars || [];
  sel.replaceChildren(
    el("option", { value: "", textContent: "All focus areas" }),
    ...pillars.map((p) => el("option", { value: String(p.pillar_id), textContent: p.pillar_name }))
  );
  const currentProg = programOf(app.entry.program_id);
  sel.value = currentProg?.pillar_id ? String(currentProg.pillar_id) : (app.entry.pillar_id ? String(app.entry.pillar_id) : "");
}

function buildProgramSelect() {
  buildPillarSelect();
  refreshProgramOptions();
}

function refreshProgramOptions() {
  const sel = $("program");
  const pillarId = Number($("pillar")?.value) || null;
  const pool = pillarId ? app.lookups.programs.filter((x) => x.pillar_id === pillarId) : app.lookups.programs;
  const group = (label, type) => {
    const g = el("optgroup", { label });
    for (const p of pool.filter((x) => x.type === type)) g.append(el("option", { value: String(p.program_id), textContent: `${p.name} (${p.location_name})` }));
    return g.childElementCount ? g : null;
  };
  sel.replaceChildren(el("option", { value: "", textContent: "Choose..." }), ...[group("Projects", "project"), group("Businesses", "business")].filter(Boolean));
  sel.value = app.entry.program_id && pool.some((p) => p.program_id === app.entry.program_id) ? String(app.entry.program_id) : "";
}

function renderMetrics() {
  const t = typeOf(app.entry.entry_type_id);
  const list = !t ? [] : app.lookups.metric_types.filter((m) => !t.metric_type_ids || t.metric_type_ids.includes(m.metric_type_id));
  $("step-numbers").hidden = list.length === 0;
  $("metrics").replaceChildren(...list.map((m) => {
    const input = el("input", { type: "number", inputMode: "decimal", min: "0", step: "any", value: app.entry.metrics[m.metric_type_id] ?? "" });
    input.dataset.metric = String(m.metric_type_id);
    return el("label", { className: "field" }, `${metricLabel(m)} (${m.unit})`, input);
  }));
}

// ---- GPS
function renderGps(progress) {
  const e = app.entry;
  const box = $("gps-box");
  const text = $("gps-text");
  box.className = "gps";
  if (progress !== undefined) text.textContent = `Finding your location... accuracy now ${Math.round(progress)} m`;
  else if (app.gpsBusy) text.textContent = "Finding your location...";
  else if (e.location?.source === "gps") { box.classList.add("gps--ok"); text.textContent = `GPS saved. Accurate to about ${Math.round(e.location.accuracy_m)} m.`; }
  else if (e.location?.source === "program") {
    box.classList.add("gps--fallback");
    const reasons = { permission_denied: "location is turned off for this app", unavailable: "the phone could not get a good position", timeout: "the phone took too long", unsupported: "this phone cannot do GPS" };
    const place = programOf(e.program_id)?.location_name;
    text.textContent = `No GPS because ${reasons[e.location.gps_error] || "of a problem"}. We will use the project's place${place ? `: ${place}` : ""}.`;
  } else text.textContent = "GPS not tried yet.";
  $("gps-retry").disabled = app.gpsBusy;
}

async function startGps() {
  const e = app.entry;
  const run = ++app.gpsRun;
  app.gpsBusy = true;
  renderGps();
  const result = await captureGps((a) => { if (run === app.gpsRun) renderGps(a); });
  if (run !== app.gpsRun) return;
  app.gpsBusy = false;
  e.location = result.source === "gps"
    ? { source: "gps", latitude: result.latitude, longitude: result.longitude, accuracy_m: result.accuracy_m, captured_at: result.captured_at }
    : { source: "program", gps_error: result.gps_error };
  renderGps();
  persist();
}

// ---- photos
function renderPhotos() {
  const list = $("photos");
  list.replaceChildren(...app.entry.photos.map((p, i) => photoCard(p, i)));
}

function photoCard(p, index) {
  const li = $("tpl-photo").content.firstElementChild.cloneNode(true);
  li.dataset.photo = p.photo_uuid;
  li.querySelector(".photo__thumb").src = p.thumb;
  li.querySelector(".photo__thumb").alt = `Photo ${index + 1}`;
  li.querySelector(".photo__storage").textContent = p.upload_status === "uploaded" ? "Uploaded" : "On this phone";
  li.querySelector(".photo__meta").textContent = `Photo ${index + 1} · ${Math.round(p.bytes / 1024)} KB`;
  li.querySelector('[data-f="shows_people"]').checked = p.shows_people;
  li.querySelector('[data-f="shows_minor"]').checked = p.shows_minor;
  li.querySelector('[data-f="consent_method"]').value = p.consent_method || "";
  const people = li.querySelector("[data-people]");
  people.replaceChildren(...p.people.map((c) => personRow(c)));
  li.querySelector('[data-act="copy-people"]').hidden = !previousPeople(p);
  li.querySelector("[data-people-box]").hidden = !p.shows_people;
  return li;
}

function previousPeople(p) {
  const i = app.entry.photos.indexOf(p);
  for (let j = i - 1; j >= 0; j--) { const q = app.entry.photos[j]; if (q.shows_people && q.people.some((c) => c.first || c.last)) return q; }
  return null;
}

function personRow(c) {
  const li = $("tpl-person").content.firstElementChild.cloneNode(true);
  for (const input of li.querySelectorAll("[data-p]")) {
    if (input.type === "checkbox") input.checked = Boolean(c[input.dataset.p]);
    else input.value = c[input.dataset.p] || "";
  }
  li.querySelector("[data-guardian]").hidden = !c.is_minor;
  return li;
}

const blankPerson = () => ({ first: "", last: "", is_minor: false, guardian_first: "", guardian_last: "", guardian_relationship: "" });

async function addFiles(files) {
  const e = app.entry;
  const room = MAX_PHOTOS - e.photos.length - (e.existing_photos || 0);
  const chosen = [...files].slice(0, Math.max(0, room));
  if (files.length > chosen.length) toast(e.existing_photos ? `This report already has ${e.existing_photos} photo(s). Only ${MAX_PHOTOS} fit in one entry.` : `Only ${MAX_PHOTOS} photos fit in one entry.`);
  for (const file of chosen) {
    $("photo-status").textContent = "Making the photo smaller...";
    try {
      const out = await processImage(file);
      const uuid = crypto.randomUUID();
      // The full photo goes in its own store (big); the entry keeps only the small facts and thumbnail.
      if (app.entry !== e) return; // the worker left this entry while the photo was being made
      await db.put("photos", { photo_uuid: uuid, entry_uuid: e.client_uuid, blob: out.blob });
      const taken = file.lastModified && file.lastModified <= Date.now() ? new Date(file.lastModified).toISOString() : nowIso();
      // Fail closed: assume people are shown until the worker says otherwise.
      e.photos.push({ photo_uuid: uuid, mime: out.mime, bytes: out.bytes, width: out.width, height: out.height, thumb: out.thumb, taken_at: taken, shows_people: true, shows_minor: false, consent_method: "", people: [blankPerson()], upload_status: "local" });
      await persist();
      renderPhotos();
    } catch (err) {
      console.error("photo failed", err?.name);
      toast("That photo could not be used. Please try another one.");
    }
  }
  $("photo-status").textContent = "";
}

function onPhotoEvent(ev) {
  const card = ev.target.closest("[data-photo]");
  if (!card) return;
  const p = app.entry.photos.find((x) => x.photo_uuid === card.dataset.photo);
  if (!p) return;
  // Checkboxes and drop-downs are handled on "change" only (they also fire "input", which would double up).
  if (ev.type === "input" && (ev.target.type === "checkbox" || ev.target.tagName === "SELECT")) return;
  const personLi = ev.target.closest("[data-person]");
  const act = ev.target.closest("[data-act]")?.dataset.act;

  if (ev.type === "click") {
    if (act === "remove-photo") {
      if (!confirm("Remove this photo?")) return;
      app.entry.photos = app.entry.photos.filter((x) => x !== p);
      db.del("photos", p.photo_uuid);
      renderPhotos();
    } else if (act === "add-person") { p.people.push(blankPerson()); card.querySelector("[data-people]").append(personRow(p.people.at(-1))); }
    else if (act === "copy-people") {
      const q = previousPeople(p);
      if (q) { p.people = structuredClone(q.people); p.consent_method = q.consent_method; p.shows_minor = q.shows_minor; renderPhotos(); }
    } else if (act === "remove-person" && personLi) {
      const idx = [...card.querySelectorAll("[data-person]")].indexOf(personLi);
      p.people.splice(idx, 1);
      personLi.remove();
    } else return;
    touch();
    return;
  }

  // input / change events
  const f = ev.target.dataset.f;
  if (f === "shows_people") {
    p.shows_people = ev.target.checked;
    if (!p.shows_people) { p.shows_minor = false; }
    else if (!p.people.length) p.people.push(blankPerson());
    renderPhotos();
    document.querySelector(`[data-photo="${p.photo_uuid}"] [data-f="shows_people"]`)?.focus(); // keep keyboard focus after redraw
  } else if (f === "shows_minor") p.shows_minor = ev.target.checked;
  else if (f === "consent_method") p.consent_method = ev.target.value;
  else if (personLi && ev.target.dataset.p) {
    const idx = [...card.querySelectorAll("[data-person]")].indexOf(personLi);
    const c = p.people[idx];
    const key = ev.target.dataset.p;
    c[key] = ev.target.type === "checkbox" ? ev.target.checked : ev.target.value;
    if (key === "is_minor") { personLi.querySelector("[data-guardian]").hidden = !c.is_minor; if (c.is_minor) p.shows_minor = true; card.querySelector('[data-f="shows_minor"]').checked = p.shows_minor; }
  } else return;
  touch();
}

// ---- validating and saving
function validate(e) {
  const errs = [];
  const t = typeOf(e.entry_type_id);
  if (!t) errs.push(["Choose what kind of entry this is.", "#type-choices input"]);
  if (!e.program_id) errs.push(["Choose a project or business.", "#program"]);
  if (!e.entry_date || e.entry_date > todayLocal()) errs.push(["The date cannot be empty or in the future.", "#date"]);
  if (t) {
    const ids = t.metric_type_ids ?? app.lookups.metric_types.map((m) => m.metric_type_id);
    const vals = ids.map((id) => e.metrics[id]).filter((v) => v !== undefined && v !== "" && v !== null);
    if (vals.some((v) => !Number.isFinite(Number(v)) || Number(v) < 0)) errs.push(["Numbers must be 0 or more.", "#metrics input"]);
    else if (t.metric_type_ids && t.metric_type_ids.length && !vals.length) errs.push(["Add at least one number.", "#metrics input"]);
  }
  if (e.mode === "fix") { /* the place stays as it was */ }
  else if (app.gpsBusy) errs.push(["Still finding your location. Wait a moment, then save.", "#gps-retry"]);
  else if (!e.location) errs.push(["Tap Try GPS again, or wait for it to finish.", "#gps-retry"]);
  e.photos.forEach((p, i) => {
    const n = `Photo ${i + 1}`;
    if (!p.shows_people) return;
    if (!p.consent_method) errs.push([`${n}: choose how the people agreed.`, `[data-photo="${p.photo_uuid}"] [data-f="consent_method"]`]);
    const named = p.people.filter((c) => c.first.trim() || c.last.trim() || c.is_minor);
    if (!named.length) errs.push([`${n}: add the name of each person, or untick "People are in this photo".`, `[data-photo="${p.photo_uuid}"] [data-p="first"]`]);
    for (const c of named) {
      if (!c.first.trim() || !c.last.trim()) errs.push([`${n}: each person needs a first and last name.`, `[data-photo="${p.photo_uuid}"] [data-p="first"]`]);
      if (c.is_minor && !(c.guardian_first.trim() && c.guardian_last.trim() && c.guardian_relationship.trim())) errs.push([`${n}: a child needs a guardian's first name, last name and relationship.`, `[data-photo="${p.photo_uuid}"] [data-p="guardian_first"]`]);
    }
    if (p.shows_minor && !named.some((c) => c.is_minor)) errs.push([`${n}: you said a child is in it. Add the child and tick "under 18".`, `[data-photo="${p.photo_uuid}"] [data-p="is_minor"]`]);
  });
  return errs;
}

function tidyPeople(e) {
  // Drop blank rows and trim names before saving.
  for (const p of e.photos) {
    p.people = p.people.filter((c) => c.first.trim() || c.last.trim() || c.is_minor)
      .map((c) => ({ ...c, first: c.first.trim(), last: c.last.trim(), guardian_first: c.guardian_first.trim(), guardian_last: c.guardian_last.trim(), guardian_relationship: c.guardian_relationship.trim() }));
    if (!p.shows_people) p.people = [];
    p.shows_minor = p.shows_people && p.people.some((c) => c.is_minor);
  }
}

async function submitForm(ev) {
  ev.preventDefault();
  const e = app.entry;
  e.note = $("note").value.trim();
  const errs = validate(e);
  const box = $("errors");
  if (errs.length) {
    box.replaceChildren(el("strong", { textContent: "Please fix these first:" }), el("ul", {}, ...errs.map(([m]) => el("li", { textContent: m }))));
    box.hidden = false;
    box.focus();
    document.querySelector(errs[0][1])?.scrollIntoView?.({ block: "center" });
    return;
  }
  tidyPeople(e);
  e.status = "queued"; e.error = ""; e.confirmed = false;
  await persist();
  app.gpsRun++;
  app.gpsBusy = false;
  app.entry = null;
  show("home");
  const what = e.mode === "fix" ? "Fix saved on phone." : "Saved on phone.";
  toast(navigator.onLine ? `${what} Sending now...` : `${what} It will send when the internet is back.`);
  await renderAll();
  sync.syncNow({ resetBackoff: true });
}

function onFormInput(ev) {
  const e = app.entry;
  const t = ev.target;
  if (t.closest("#photos")) return;
  if (t.id === "pillar") {
    e.pillar_id = t.value ? Number(t.value) : null;
    refreshProgramOptions();
    if (!$("program").value) e.program_id = null;
    renderGps();
  }
  else if (t.id === "program") {
    e.program_id = t.value ? Number(t.value) : null;
    const p = programOf(e.program_id);
    if (p?.pillar_id && $("pillar")) { $("pillar").value = String(p.pillar_id); e.pillar_id = p.pillar_id; }
    renderGps();
  }
  else if (t.id === "date") e.entry_date = t.value;
  else if (t.id === "note") e.note = t.value;
  else if (t.name === "entry_type") {
    e.entry_type_id = Number(t.value);
    const allowed = typeOf(e.entry_type_id)?.metric_type_ids;
    if (allowed) for (const id of Object.keys(e.metrics)) if (!allowed.includes(Number(id))) delete e.metrics[id];
    $("form-h").textContent = "Entry";
    renderMetrics();
  } else if (t.dataset.metric) e.metrics[t.dataset.metric] = t.value;
  else return;
  touch();
}

// ------------------------------------------------------------------ data from the server
async function refreshFromServer() {
  if (!navigator.onLine) return;
  try {
    const r = await sync.getJson("/field/api/lookups");
    if (r.status === 200) { app.lookups = r.data; await db.setMeta("lookups", r.data); }
    else if (r.status === 401) { sync.state.authNeeded = true; }
    const m = await sync.getJson("/field/api/my-entries");
    if (m.status === 200) { app.mine = m.data.entries; await db.setMeta("mine", app.mine); }
  } catch { /* offline or server problem: keep what we have */ }
}

async function tidyOld() {
  const cutoff = Date.now() - KEEP_SYNCED_DAYS * 86400000;
  for (const e of await db.all("entries")) {
    if (e.status === "synced" && Date.parse(e.synced_at) < cutoff) await db.del("entries", e.client_uuid);
  }
}

// ------------------------------------------------------------------ start
async function init() {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/field/sw.js", { scope: "/field" }).catch(() => {});
  navigator.storage?.persist?.().catch(() => {}); // ask the browser not to clear our data when space is low

  app.lookups = (await db.getMeta("lookups")) || null;
  app.mine = (await db.getMeta("mine")) || [];

  $("new-entry").onclick = () => {
    if (!app.lookups) return toast("Connect to the internet once so the app can load your projects.");
    openForm(newEntry());
  };
  if (app.lookups) $("new-entry").disabled = false;
  $("back").onclick = closeForm;
  $("save-draft").onclick = saveDraftExplicit;
  $("sync-now").onclick = () => sync.syncNow({ resetBackoff: true });
  window.addEventListener("beforeinstallprompt", (ev) => {
    ev.preventDefault();
    app.installPrompt = ev;
    $("install-app").hidden = false;
  });
  window.addEventListener("appinstalled", () => {
    app.installPrompt = null;
    $("install-app").hidden = true;
  });
  $("install-app").onclick = async () => {
    if (!app.installPrompt) return;
    app.installPrompt.prompt();
    await app.installPrompt.userChoice.catch(() => null);
    app.installPrompt = null;
    $("install-app").hidden = true;
  };
  $("gps-retry").onclick = startGps;
  $("photo-camera").onclick = () => $("file-camera").click();
  $("photo-gallery").onclick = () => $("file-gallery").click();
  for (const id of ["file-camera", "file-gallery"]) $(id).onchange = (ev) => { const files = ev.target.files; addFiles(files).finally(() => { ev.target.value = ""; }); };
  $("entry-form").addEventListener("submit", submitForm);
  $("entry-form").addEventListener("input", onFormInput);
  $("entry-form").addEventListener("change", onFormInput);
  for (const type of ["click", "input", "change"]) $("photos").addEventListener(type, onPhotoEvent);
  addEventListener("pagehide", persist);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") persist(); });
  addEventListener("online", async () => { renderNet(); await refreshFromServer(); renderAll(); });
  addEventListener("offline", renderNet);
  sync.onChange(() => renderAll());

  await sync.resetStale();
  await tidyOld();
  // A draft that was open when the app closed: offer it first (it is at the top of the list).
  await renderAll();
  sync.startAutoSync();
  await refreshFromServer();
  await renderAll();
  $("new-entry").disabled = false;
  // After each send round, refresh the office statuses.
  sync.onChange(() => { if (!sync.isRunning() && navigator.onLine) refreshFromServer().then(renderAll); });
}

init().catch(() => {
  const banner = $("banner");
  banner.textContent = "Your reports could not load. Reload the app to try again.";
  banner.hidden = false;
});
