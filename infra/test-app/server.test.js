// Tests the hosting test page with working and broken database connections.
// Run from the top of the repository: node --test infra/test-app/server.test.js
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");

const SERVER = path.join(__dirname, "server.js");

// Starts a fake database that replies with `reply`, or never replies if it's null.
async function fakeDatabase(t, reply) {
  const state = { connections: 0, received: null };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    state.connections += 1;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.on("data", (data) => {
      state.received = data;
      if (reply) socket.write(reply);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.port = server.address().port;
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return state;
}

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const settings = (port) => ({
  DB_HOST: "127.0.0.1",
  DB_PORT: String(port),
  DB_NAME: "srac",
  DB_USER: "example-user",
  DB_PASSWORD: "example-password",
});

async function startApp(t, dbSettings) {
  const port = await unusedPort();
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("DB_"))
  );
  const child = spawn(process.execPath, [SERVER], {
    env: { ...env, ...dbSettings, PORT: String(port) },
  });
  const app = { url: `http://127.0.0.1:${port}`, log: "" };
  t.after(() => child.kill());
  await new Promise((resolve, reject) => {
    const onData = (data) => {
      app.log += data;
      if (app.log.includes("running")) resolve();
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", () => reject(new Error(`The app stopped: ${app.log}`)));
  });
  return app;
}

test("is ready when the database offers encryption", async (t) => {
  const db = await fakeDatabase(t, "S");
  const app = await startApp(t, settings(db.port));
  const responses = await Promise.all(
    Array.from({ length: 20 }, () => fetch(`${app.url}/health/ready`))
  );
  assert.ok(responses.every((response) => response.status === 200));
  assert.equal(await responses[0].text(), '{"ok":true}');
  assert.equal(db.connections, 1, "visits at the same time should share one check");
  assert.equal(db.received.toString("hex"), "0000000804d2162f", "should only ask for encryption");
  assert.doesNotMatch(app.log, /example-(user|password)/);
});

test("serves only the pages and methods it should", async (t) => {
  const app = await startApp(t, {});
  const home = await fetch(app.url);
  assert.equal(home.status, 200);
  assert.ok(home.headers.get("content-security-policy"));
  assert.equal((await fetch(`${app.url}/health/live`)).status, 200);
  assert.equal((await fetch(`${app.url}/admin`)).status, 404);
  assert.equal((await fetch(app.url, { method: "POST" })).status, 405);
  assert.equal(await (await fetch(app.url, { method: "HEAD" })).text(), "");
});

const problems = {
  "the database doesn't offer encryption": async (t) => settings((await fakeDatabase(t, "N")).port),
  "the database can't be reached": async () => settings(await unusedPort()),
  "the database doesn't reply": async (t) => settings((await fakeDatabase(t, null)).port),
  "the password is missing": async () => ({ ...settings(5432), DB_PASSWORD: "" }),
  "the port is invalid": async () => ({ ...settings(5432), DB_PORT: "abc" }),
};

for (const [problem, makeSettings] of Object.entries(problems)) {
  test(`isn't ready, but stays running, when ${problem}`, { timeout: 10_000 }, async (t) => {
    const app = await startApp(t, await makeSettings(t));
    const ready = await fetch(`${app.url}/health/ready`);
    assert.equal(ready.status, 503);
    assert.equal(await ready.text(), '{"ok":false}', "visitors shouldn't see the reason");
    assert.equal((await fetch(`${app.url}/health/live`)).status, 200);
  });
}
