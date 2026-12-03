// The outbox: sends saved entries and their photos to the server, and never loses or duplicates one.
//
// Why that is safe:
//   - every entry has a client_uuid and every photo a photo_uuid, made on the phone. The server
//     treats a repeat as "already have it" and answers with the same result, so we can always retry.
//   - the order is entry first (with its consent records, in one server transaction), then each
//     photo one at a time. Nothing is deleted from the phone until the server says OK:
//     the full-size photo goes only after ITS upload is confirmed; the entry is marked "synced" only
//     when the entry AND all its photos are confirmed. (Small thumbnails stay.)
//   - if the app dies mid-way, status "syncing" is treated as "queued" on the next start and the
//     whole thing simply runs again.
import * as db from "./db.js";

const HEADERS = { "X-Requested-With": "srca-field" }; // the server's CSRF rule for the API
const ENTRY_TIMEOUT_MS = 30000;
const PHOTO_TIMEOUT_MS = 180000; // a 400 KB photo on a bad connection can take minutes
const BASE_DELAY_MS = 2000;
const MAX_DELAY_MS = 5 * 60 * 1000;
const IDLE_RETRY_MS = 30000; // while something is waiting, look again at least this often

const events = new EventTarget();
export const onChange = (fn) => events.addEventListener("change", fn);
const emit = () => events.dispatchEvent(new Event("change"));

let running = false;
let failures = 0; // consecutive failed rounds: drives the backoff
let timer = null;
export const state = { authNeeded: false, lastError: "" };

class NetworkError extends Error {}

// One request. Resolves { status, data }; rejects with NetworkError when there was no usable answer.
async function request(method, url, { json, blob, timeout }) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeout);
  try {
    const headers = { ...HEADERS };
    let body;
    if (json) { headers["Content-Type"] = "application/json"; body = JSON.stringify(json); }
    if (blob) { headers["Content-Type"] = blob.type; body = blob; }
    const res = await fetch(url, { method, headers, body, credentials: "same-origin", signal: controller.signal, redirect: "manual" });
    if (res.type === "opaqueredirect") return { status: 401, data: {} }; // sent to the login page: not signed in
    let data = {};
    try { data = await res.json(); } catch { /* no JSON body */ }
    return { status: res.status, data };
  } catch (err) {
    throw new NetworkError(err?.message || "network");
  } finally {
    clearTimeout(t);
  }
}

export async function getJson(url) {
  return request("GET", url, { timeout: 20000 });
}

// The numbers and photos of an entry, as the server wants them.
function metricsOf(e) {
  const typeIds = e.allowed_metric_ids; // set by the form (null = any)
  return Object.entries(e.metrics || {})
    .filter(([id, v]) => v !== "" && v !== null && Number.isFinite(Number(v)) && (!typeIds || typeIds.includes(Number(id))))
    .map(([id, v]) => ({ metric_type_id: Number(id), value: Number(v) }));
}

// What the server needs for an entry. recorded_by is NOT sent: the server takes it from the login.
function buildPayload(e) {
  return {
    client_uuid: e.client_uuid, program_id: e.program_id, entry_type_id: e.entry_type_id, entry_date: e.entry_date,
    note: e.note || null, device_created_at: e.device_created_at, location: e.location,
    metrics: metricsOf(e),
    photos: photosOf(e),
  };
}

// A fix for an entry the office sent back: only what may change, plus the new photos.
function buildFixPayload(e) {
  return {
    resubmit_id: e.resubmit_id, base_version: e.base_version, program_id: e.program_id, entry_date: e.entry_date,
    note: e.note || null, metrics: metricsOf(e), photos: photosOf(e),
  };
}

function photosOf(e) {
  return (e.photos || []).map((p) => ({
      photo_uuid: p.photo_uuid, mime: p.mime, bytes: p.bytes, width: p.width, height: p.height, taken_at: p.taken_at,
      shows_people: p.shows_people, shows_minor: p.shows_people && p.shows_minor,
      consent_method: p.shows_people ? p.consent_method : undefined,
      people: p.shows_people ? p.people.map((c) => ({ ...c, consented_at: p.taken_at })) : [],
  }));
}

const messageOf = (data, fallback) => (data?.errors?.map((x) => x.message).join(" ") || data?.message || fallback);

async function save(e) {
  e.updated_at = new Date().toISOString();
  await db.put("entries", e);
  emit();
}

// Sends one entry. Returns "ok" | "stop" (no point continuing: offline, signed out, server down) | "failed" (this entry is bad; carry on).
async function sendEntry(e) {
  try {
    if (!e.confirmed) {
      const r = e.mode === "fix"
        ? await request("POST", `/field/api/entries/${e.client_uuid}/resubmit`, { json: buildFixPayload(e), timeout: ENTRY_TIMEOUT_MS })
        : await request("POST", "/field/api/entries", { json: buildPayload(e), timeout: ENTRY_TIMEOUT_MS });
      if (r.status === 200 || r.status === 201) {
        e.confirmed = true;
        e.server_entry_id = r.data.entry_id;
        e.review_status = r.data.review_status;
        for (const sp of r.data.photos || []) {
          const p = e.photos.find((x) => x.photo_uuid === sp.photo_uuid);
          if (p && sp.upload_status === "uploaded") { p.upload_status = "uploaded"; await db.del("photos", p.photo_uuid); }
        }
        await save(e);
      } else if (r.status === 401) {
        state.authNeeded = true; return "stop";
      } else if (r.status === 429 || r.status >= 500) {
        e.error = "The office server is busy. We will try again."; return "stop";
      } else {
        e.status = "failed"; e.error = messageOf(r.data, "The server could not accept this entry."); await save(e); return "failed";
      }
    }
    for (const p of e.photos) {
      if (p.upload_status === "uploaded") continue;
      const rec = await db.get("photos", p.photo_uuid);
      if (!rec?.blob) { e.status = "failed"; e.error = "A photo is missing from this phone."; await save(e); return "failed"; }
      e.progress = `Sending photo ${e.photos.filter((x) => x.upload_status === "uploaded").length + 1} of ${e.photos.length}`;
      emit();
      const r = await request("PUT", `/field/api/photos/${p.photo_uuid}`, { blob: rec.blob, timeout: PHOTO_TIMEOUT_MS });
      if (r.status === 200) {
        p.upload_status = "uploaded";
        await save(e);
        await db.del("photos", p.photo_uuid); // only now: the server has confirmed this photo
      } else if (r.status === 401) {
        state.authNeeded = true; return "stop";
      } else if (r.status === 429 || r.status >= 500) {
        e.error = r.status === 503 ? "Photo storage is not ready yet. We will try again." : "The office server is busy. We will try again."; return "stop";
      } else if (r.status === 413) {
        // Too big for the server. Name the real problem instead of a vague "not accepted"; the photo
        // stays on the phone (it is only deleted after the server confirms it), so nothing is lost.
        e.status = "failed"; e.error = "This photo is too big to send. It is still saved on this phone. Ask the office for help."; await save(e); return "failed";
      } else {
        e.status = "failed"; e.error = messageOf(r.data, "The server did not accept a photo."); await save(e); return "failed";
      }
    }
    e.status = "synced"; e.synced_at = new Date().toISOString(); e.error = ""; e.progress = "";
    await save(e);
    return "ok";
  } catch (err) {
    if (err instanceof NetworkError) { e.error = "No internet right now. We will try again."; return "stop"; }
    throw err;
  }
}

async function runOnce() {
  const entries = (await db.all("entries"))
    .filter((e) => e.status === "queued" || e.status === "syncing")
    .sort((a, b) => (a.device_created_at < b.device_created_at ? -1 : 1));
  let hadSuccess = false;
  let stopped = false;
  for (const e of entries) {
    e.status = "syncing"; e.error = ""; await save(e);
    const result = await sendEntry(e);
    if (result === "ok") hadSuccess = true;
    if (result === "stop") { e.status = "queued"; state.lastError = e.error || ""; await save(e); stopped = true; break; }
  }
  if (hadSuccess) { failures = 0; state.authNeeded = false; state.lastError = ""; }
  if (stopped) failures++;
}

export async function pendingCount() {
  return (await db.all("entries")).filter((e) => e.status === "queued" || e.status === "syncing").length;
}

// At app start: an entry left "syncing" by a closed tab goes back to "queued".
export async function resetStale() {
  for (const e of await db.all("entries")) {
    if (e.status === "syncing") { e.status = "queued"; await db.put("entries", e); }
  }
}

export async function syncNow({ resetBackoff = false } = {}) {
  if (resetBackoff) { failures = 0; state.authNeeded = false; }
  if (running) return;
  running = true;
  clearTimeout(timer);
  emit();
  try {
    // Two open tabs must not send the same entries at the same time.
    if (navigator.locks) await navigator.locks.request("srca-field-sync", { ifAvailable: true }, async (lock) => { if (lock) await runOnce(); });
    else await runOnce();
  } finally {
    running = false;
    emit();
    schedule();
  }
}

export const isRunning = () => running;

// Look again later while anything is still waiting: soon after a failure (2 s, 4 s, 8 s ... up to
// 5 min, with a little randomness so many phones do not all retry together), every 30 s otherwise.
async function schedule() {
  clearTimeout(timer);
  if (state.authNeeded || (await pendingCount()) === 0) return;
  const backoff = failures ? Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (failures - 1)) * (0.75 + Math.random() * 0.5) : IDLE_RETRY_MS;
  timer = setTimeout(() => { if (navigator.onLine !== false) syncNow(); else schedule(); }, backoff);
}

export function startAutoSync() {
  addEventListener("online", () => syncNow({ resetBackoff: true }));
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") syncNow(); });
  syncNow();
}
