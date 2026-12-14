import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
test(
  "expiry, abrupt connector death, restart and offline service",
  { timeout: 25000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "p-"));
    const options = { env: { HOME: home, PATH: "/bin:/usr/bin:/usr/sbin" } };
    const app = http.createServer().listen(0, "127.0.0.1");
    await once(app, "listening");
    let child;
    t.after(() => {
      if (child?.exitCode === null && !child.signalCode) child.kill();
      app.close();
      rmSync(home, { recursive: true, force: true });
    });
    const path = join(home, "owner.json");
    writeFileSync(
      path,
      JSON.stringify({
        team: "fixture",
        services: [
          {
            name: "workshop",
            port: app.address().port,
            pid: process.pid,
            host: "workshop.example.invalid",
            root: process.cwd(),
            reviewers: ["test@example.org"],
            aud: "a".repeat(64),
            seconds: 1,
          },
        ],
      }),
      { mode: 0o600 },
    );
    const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
    async function start() {
      child = spawn(process.execPath, [cli, "serve", path], options);
      const result = await Promise.race([
        once(child.stdout, "data"),
        once(child, "exit"),
      ]);
      assert.match(String(result[0]), /ready/);
    }
    const run = async (op) =>
      JSON.parse(
        (
          await promisify(execFile)(
            process.execPath,
            [cli, op, "workshop"],
            options,
          )
        ).stdout,
      );
    await start();
    assert.equal((await run("publish")).state, "published");
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal((await run("get")).state, "stopped");
    await run("publish");
    child.kill("SIGKILL");
    await once(child, "exit");
    await start();
    assert.equal((await run("get")).state, "stopped");
    app.close();
    assert.equal((await run("get")).state, "offline");
    assert.equal((await run("suspend")).state, "suspended");
    child.kill();
    await once(child, "exit");
    await start();
    assert.equal((await run("get")).state, "suspended");
    await assert.rejects(run("publish"), (e) =>
      e.stdout.includes("REVIEW_SUSPENDED"),
    );
    child.kill();
    await once(child, "exit");
  },
);

test("managed startup reaches heartbeat, refuses a duplicate and cleans up after process loss", async (t) => {
  const { managed } = await import("./device.js");
  const { generateKeyPair, exportSPKI } = await import("jose");
  const { publicKey } = await generateKeyPair("ES256");
  const app = http.createServer().listen(0, "127.0.0.1");
  await once(app, "listening");
  const dir = mkdtempSync(join(tmpdir(), "managed-"));
  const file = join(dir, "device.json");
  t.after(() => {
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(
    file,
    JSON.stringify({
      management: "control.example.org",
      previewDomain: "test.example.net",
      token: "x".repeat(43),
      publicKey: await exportSPKI(publicKey),
      device: crypto.randomUUID(),
      service: {
        name: "app",
        pid: process.pid,
        branch: "main",
        root: process.cwd(),
        port: app.address().port,
        seconds: 300,
      },
    }),
    { mode: 0o600 },
  );
  const events = [],
    leases = new Set();
  let current,
    lose = false;
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const action = url.split("/").pop();
    const data = JSON.parse(opts.body);
    events.push(action);
    if (action === "publish") {
      assert.ok(data.lease && !leases.has(data.lease));
      leases.add(data.lease);
      current = crypto.randomUUID();
      if (lose) app.close();
      return Response.json({
        id: current,
        host: current + ".test.example.net",
        expires: Math.floor(Date.now() / 1000) + 300,
        routed: false,
      });
    }
    assert.equal(data.id, current);
    return Response.json({});
  });
  const stop = await managed(file);
  try {
    assert.deepEqual(events, ["publish", "heartbeat"]);
    await assert.rejects(managed(file), { code: "EADDRINUSE" });
    assert.equal(events.length, 2);
  } finally {
    await stop();
  }
  lose = true;
  await assert.rejects(managed(file));
  assert.deepEqual(events, ["publish", "heartbeat", "stop", "publish", "stop"]);
});

// These checks share the two fixed loopback ports with the connector.
// Register them in the same test process for sequential execution.
import "./transport-checks.js";
import "./provider/start-checks.js";
