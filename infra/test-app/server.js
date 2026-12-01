// Temporary hosting test page. The real SR&C app will replace it.
// It tests hosting, not the app: it has no packages, login, forms or stored data.
"use strict";

const http = require("node:http");
const net = require("node:net");

const REQUIRED = ["DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASSWORD"];
const CHECK_TIMEOUT_MS = 3000;
// Share recent results so repeated visits can't open many database connections.
const CACHE_MS = 5000;

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Solomon Rise | Coming soon</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#082E47;color:#fff;font-family:system-ui,sans-serif}
main{padding:2rem;max-width:36rem;text-align:center}
h1{font-family:Georgia,serif;font-size:2.5rem;margin:0 0 1rem}
p{color:#A8EBF6;font-size:1.15rem;line-height:1.5}
</style>
</head>
<body><main><h1>Solomon Rise</h1><p>Our new website is coming soon.</p></main></body>
</html>`;

// PostgreSQL clients can ask for encryption before they log in. A reply of "S" means yes.
// This tests the network path and encryption support without sending a username or password.
function checkDatabase(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let finished = false;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    // Limits the whole check, including DNS lookup.
    const timer = setTimeout(() => finish("timeout"), CHECK_TIMEOUT_MS);
    socket.once("connect", () =>
      socket.write(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]))
    );
    socket.once("data", (data) =>
      finish(data[0] === 0x53 ? "ok" : "encryption_not_offered")
    );
    socket.once("error", () => finish("unreachable"));
    socket.once("close", () => finish("closed"));
  });
}

async function checkReady() {
  const missing = REQUIRED.filter((name) => !process.env[name]);
  // Only log setting names, never their values.
  if (missing.length) return { ok: false, reason: `missing settings: ${missing.join(", ")}` };
  const port = Number(process.env.DB_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: "invalid DB_PORT" };
  const database = await checkDatabase(process.env.DB_HOST, port);
  return { ok: database === "ok", reason: `database: ${database}` };
}

let cached = { at: -Infinity, promise: null };
let lastReason = null;

function ready() {
  if (Date.now() - cached.at > CACHE_MS) {
    const promise = checkReady().catch(() => ({ ok: false, reason: "check failed" }));
    cached = { at: Date.now(), promise };
    // Log changes only, so regular health checks don't fill the logs.
    promise.then((result) => {
      if (result.reason !== lastReason) console.log(`Readiness: ${result.ok} (${result.reason})`);
      lastReason = result.reason;
    });
  }
  return cached.promise;
}

function send(req, res, status, type, body) {
  res.writeHead(status, {
    "Content-Type": type,
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  res.end(req.method === "HEAD" ? undefined : body);
}

const server = http.createServer(async (req, res) => {
  const path = req.url.split("?", 1)[0];
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    return send(req, res, 405, "text/plain; charset=utf-8", "Method not allowed");
  }
  if (path === "/") return send(req, res, 200, "text/html; charset=utf-8", PAGE);
  // Only checks that the app is running.
  if (path === "/health/live") return send(req, res, 200, "application/json", '{"ok":true}');
  // Used by the load balancer. Visitors only see true or false, not the reason.
  if (path === "/health/ready") {
    const { ok } = await ready();
    return send(req, res, ok ? 200 : 503, "application/json", JSON.stringify({ ok }));
  }
  return send(req, res, 404, "text/plain; charset=utf-8", "Page not found");
});

server.listen(Number(process.env.PORT) || 8080, () =>
  console.log(`Test page is running on port ${server.address().port}`)
);

// Finish open requests when Beanstalk stops or updates the server.
process.on("SIGTERM", () => server.close(() => process.exit(0)));
