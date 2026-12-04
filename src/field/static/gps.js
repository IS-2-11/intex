// GPS capture with the project's rule: a position counts only if accurate to 100 m or better.
// Otherwise (or on any failure) the entry uses the project's own place and records WHY:
//   permission_denied (worker said no), timeout (nothing arrived in time), unavailable (the phone
//   could not get a fix, or only a poor one), unsupported (no geolocation in this browser).
export const MAX_ACCURACY_M = 100;
const WAIT_MS = 15000;
const GOOD_ENOUGH_M = 30; // stop early when the reading is this good

// onUpdate(accuracyMetres) is called for every reading so the screen can show progress.
// waitMs: how long to look (default 15 s; "Try GPS again" passes 45 s, because without network help,
// e.g. in airplane mode, a phone can need a minute to find the satellites).
// Returns { source: "gps", latitude, longitude, accuracy_m, captured_at } or { source: "program", gps_error }.
export function captureGps(onUpdate, waitMs = WAIT_MS) {
  return new Promise((resolve) => {
    if (!("geolocation" in navigator)) return resolve({ source: "program", gps_error: "unsupported" });
    let best = null;
    let lastCode = 0;
    let finished = false;
    let watchId;
    let timer;

    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (watchId !== undefined) navigator.geolocation.clearWatch(watchId);
      if (best && best.accuracy_m <= MAX_ACCURACY_M) return resolve({ source: "gps", ...best });
      if (best) return resolve({ source: "program", gps_error: "unavailable", accuracy_m: best.accuracy_m });
      resolve({ source: "program", gps_error: lastCode === 1 ? "permission_denied" : lastCode === 2 ? "unavailable" : "timeout" });
    };

    timer = setTimeout(finish, waitMs);
    try {
      watchId = navigator.geolocation.watchPosition(
        (pos) => {
          const a = pos.coords.accuracy;
          if (!best || a < best.accuracy_m) {
            best = { latitude: pos.coords.latitude, longitude: pos.coords.longitude, accuracy_m: Math.round(a * 10) / 10, captured_at: new Date(pos.timestamp || Date.now()).toISOString() };
          }
          onUpdate?.(a);
          if (a <= GOOD_ENOUGH_M) finish();
        },
        (err) => {
          lastCode = err.code;
          if (err.code === 1) finish(); // permission denied will not fix itself
        },
        { enableHighAccuracy: true, timeout: waitMs, maximumAge: 0 },
      );
    } catch {
      finish();
    }
  });
}
