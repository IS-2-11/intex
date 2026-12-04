// Service worker for the field app. Goal: after ONE online visit the app opens and works with no
// internet at all. The server fills in VERSION (a fingerprint of the app files) and ASSETS when it
// serves this file, so a new release gets a new cache name and old caches are deleted.
//
//   - install:   store every app file in a versioned cache, and the page itself ("/field")
//   - navigate:  network first (so a new release is seen), but give up after 4 s and use the stored
//                page: on a slow or dead connection waiting is worse than a slightly older page
//   - app files: cache first (they never change within one version)
//   - /field/api and everything else: not touched here. The app handles its own offline queue.
//   - sync event (Background Sync, 12-04): when the browser says the connection is back, send the
//     waiting reports with the SAME code the page uses (static/sync.js), even if the app is closed.
//
// Two versions of this file are served (src/routes/field.js): the module version (default) imports
// sync.js; "?classic=1" drops the lines between the MODULE-ONLY markers for browsers that cannot run
// a module service worker. The page tries the module version first and falls back (static/app.js).
// MODULE-ONLY-START
import { backgroundSend } from "/field/static/sync.js";
// MODULE-ONLY-END

const VERSION = "__VERSION__";
const ASSETS = __ASSETS__;
const CACHE = `srca-field-${VERSION}`;
const SHELL = "/field";
const NAV_TIMEOUT_MS = 4000;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // cache: "reload" skips the browser's HTTP cache so we never store a stale copy of a new release.
    await Promise.all(ASSETS.map(async (url) => {
      const res = await fetch(url, { cache: "reload" });
      if (!res.ok) throw new Error(`Could not cache ${url}`); // fails the install: better no worker than a broken offline app
      await cache.put(url, res);
    }));
    // The page itself is best effort: if the worker was installed while signed out, the server
    // answers with a redirect to the login page, which must NOT be stored as the app.
    try {
      const res = await fetch(SHELL, { cache: "reload", credentials: "same-origin" });
      if (res.ok && !res.redirected) await cache.put(SHELL, res);
    } catch { /* offline right now: the first successful visit stores it */ }
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith("srca-field-") && name !== CACHE) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

async function shellResponse(request) {
  const cache = await caches.open(CACHE);
  const network = fetch(request).then(async (res) => {
    // Keep a copy of a good page (not a login redirect, not an error page).
    if (res.ok && !res.redirected) await cache.put(SHELL, res.clone());
    return res;
  });
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), NAV_TIMEOUT_MS));
  try {
    const res = await Promise.race([network, timeout]);
    if (res && (res.ok || res.redirected || res.status < 500)) return res; // includes the login redirect
  } catch { /* network failed: fall through to the stored page */ }
  network.catch(() => {}); // a late failure after the timeout must not become an unhandled rejection
  const stored = await cache.match(SHELL);
  return stored || (await network.catch(() => Response.error()));
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate" && (url.pathname === "/field" || url.pathname === "/field/")) {
    event.respondWith(shellResponse(request));
    return;
  }
  if (ASSETS.includes(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      return (await cache.match(url.pathname)) || fetch(request);
    })());
  }
});

// MODULE-ONLY-START
const OUTBOX_TAG = "srca-outbox"; // registered by the page when a report is waiting (static/app.js)
self.addEventListener("sync", (event) => {
  if (event.tag !== OUTBOX_TAG) return;
  event.waitUntil((async () => {
    try {
      await backgroundSend(); // throws while still offline: the browser then tries again later
    } finally {
      // Tell any open copy of the app to redraw its list (statuses changed in IndexedDB).
      for (const client of await self.clients.matchAll({ type: "window" })) client.postMessage({ type: "outbox-changed" });
    }
  })());
});
// MODULE-ONLY-END
