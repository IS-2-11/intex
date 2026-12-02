// P-06: External API integration (OpenStreetMap Nominatim reverse geocoding).
// Converts GPS coordinates on new field entries into a short readable place_name.
// Never throws or blocks offline field sync: returns null on timeout, network error, or non-200.
"use strict";

function formatPlace(data) {
  if (!data || typeof data !== "object") return null;
  const a = data.address || {};
  const parts = [
    a.village || a.town || a.city || a.suburb || a.hamlet || a.locality || data.name,
    a.state || a.province || a.county,
    a.country,
  ]
    .map((s) => (typeof s === "string" ? s.trim() : ""))
    .filter(Boolean);
  const unique = [...new Set(parts)];
  const label = (unique.length ? unique.join(", ") : String(data.display_name || "")).trim();
  return label ? label.slice(0, 150) : null;
}

function createGeocoder({
  fetchImpl = globalThis.fetch,
  userAgent = "SRC-INTEX-student-project",
  timeoutMs = 3500,
  enabled = true,
} = {}) {
  async function reverseGeocode(latitude, longitude) {
    if (!enabled || typeof fetchImpl !== "function") return null;
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(latitude)}&lon=${encodeURIComponent(longitude)}&zoom=14&addressdetails=1`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        headers: { "User-Agent": userAgent, Accept: "application/json" },
        signal: controller.signal,
      });
      if (!res || !res.ok) return null;
      const data = await res.json();
      return formatPlace(data);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  return { reverseGeocode, formatPlace };
}

module.exports = { createGeocoder, formatPlace };
