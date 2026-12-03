// Minimal cookie reader (we only need our own form cookie, so no cookie-parser package).
"use strict";

// Express middleware: fills req.cookies from the Cookie header. Oversized headers are ignored.
function parseCookies(req, _res, next) {
  const out = Object.create(null);
  const header = req.headers.cookie;
  if (header && header.length < 4096) {
    for (const part of header.split(";")) {
      const i = part.indexOf("=");
      if (i < 1) continue;
      const name = part.slice(0, i).trim();
      try {
        out[name] = decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        // A malformed cookie value is ignored, not an error.
      }
    }
  }
  req.cookies = out;
  next();
}

module.exports = { parseCookies };
