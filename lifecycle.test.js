import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

test("managed URL requires current routing confirmation, ready transport and an unexpired lease", async () => {
  const { managedStatus, leaseResult } = await import("./device.js");
  const pub = { host: "app.example.test", expires: 200, routed: true };
  const ack = { expires: 200, routed: true };
  const state = (healthy, response, now = 100000) =>
    managedStatus("app", pub, healthy, response, 190000, now);
  const active = state(true, ack);
  assert.equal(active.state, "published");
  assert.equal(active.url, "https://app.example.test");
  assert.equal(active.remoteHealth, "unverified");
  for (const op of ["get", "publish", "share", "update"]) {
    assert.deepEqual(leaseResult(active, op, 170000, 169999), {
      name: "app",
      managed: true,
      state: "throttled",
      error: "MANAGED_429",
      retryAt: new Date(170000).toISOString(),
    });
    assert.deepEqual(leaseResult(active, op, 170000, 170000), active);
  }
  for (const result of [
    state(false, ack),
    state(true, { expires: 200 }),
    state(true, { ...ack, routed: false }),
  ]) {
    assert.equal(result.state, "unrouted");
    assert.ok(!("url" in result));
  }
  assert.throws(() => state(true, { ...ack, expires: 201 }), /INVALID_LEASE/);
  assert.throws(() => state(true, ack, 190000), /INVALID_LEASE/);
});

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
    expires,
    lose = false;
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const action = url.split("/").pop();
    const data = JSON.parse(opts.body);
    events.push(action);
    if (action === "publish") {
      assert.ok(data.lease && !leases.has(data.lease));
      leases.add(data.lease);
      current = crypto.randomUUID();
      if (lose === "publish") app.close();
      return Response.json({
        id: current,
        host: current + ".test.example.net",
        expires: (expires = Math.floor(Date.now() / 1000) + 300),
        routed: false,
      });
    }
    assert.equal(data.id, current);
    if (action === "heartbeat") {
      assert.equal(data.healthy, false);
      if (lose === "heartbeat") app.close();
      return Response.json({ expires, routed: true });
    }
    return Response.json({ stopped: true });
  });
  assert.ok(socketPath(".").startsWith(sandbox + "/"));
  const stop = await managed(file);
  try {
    assert.deepEqual(events, ["publish", "heartbeat"]);
    await assert.rejects(managed(file), { code: "EADDRINUSE" });
    assert.equal(events.length, 2);
    const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
    const env = { HOME: sandbox, PATH: "/bin:/usr/bin:/usr/sbin" };
    const run = async (args, cwd = process.cwd()) => {
      const result = await promisify(execFile)(
        process.execPath,
        [cli, ...args],
        { env, cwd },
      ).catch((error) => error);
      return JSON.parse(result.stdout);
    };
    const info = await run(["get", "app"]);
    assert.deepEqual(info, {
      name: "app",
      managed: true,
      kind: "live-worktree",
      state: "unrouted",
      expires: new Date(expires * 1000).toISOString(),
      remoteHealth: "unverified",
    });
    assert.deepEqual(await run(["list"]), { services: [info] });
    assert.deepEqual(await run(["list"], dir), {
      error: "NO_CONNECTOR_FOR_WORKTREE",
    });
    assert.deepEqual(await run(["stop", "other"]), { error: "NOT_AUTHORIZED" });
    assert.deepEqual(await run(["suspend", "app"]), {
      error: "MANAGED_REVIEW_UNSUPPORTED",
    });
    const { Client } =
      await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } =
      await import("@modelcontextprotocol/sdk/client/stdio.js");
    const client = new Client({ name: "fixture", version: "1.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, "mcp"],
        env,
      }),
    );
    try {
      const tool = async (op) =>
        (
          await client.callTool({
            name: "preview_" + op,
            arguments: { name: "app" },
          })
        ).structuredContent;
      assert.deepEqual(await tool("get"), info);
      for (const op of ["publish", "share", "update"])
        assert.deepEqual(await tool(op), { error: "UNROUTED" });
      assert.deepEqual(await tool("stop"), {
        name: "app",
        state: "stopped",
        managed: true,
      });
      assert.equal(existsSync(socketPath(".")), false);
      assert.deepEqual(await tool("publish"), {
        error: "NO_CONNECTOR_FOR_WORKTREE",
      });
      assert.equal(app.listening, true);
    } finally {
      await client.close();
    }
    const preload =
      "globalThis.fetch = async () => new Response('private details', {status:429,headers:{'Retry-After':'47'}})";
    const start = Date.now();
    await assert.rejects(
      promisify(execFile)(
        process.execPath,
        [
          "--import=data:text/javascript," + encodeURIComponent(preload),
          cli,
          "managed",
          file,
        ],
        { env },
      ),
      (error) => {
        const { retryAt, ...rest } = JSON.parse(error.stdout);
        assert.deepEqual(rest, { error: "MANAGED_429" });
        assert.ok(Date.parse(retryAt) >= start + 47000);
        return true;
      },
    );
    assert.equal(existsSync(socketPath(".")), false);
  } finally {
    await stop();
  }
  const port = app.address().port;
  lose = "heartbeat";
  await assert.rejects(managed(file), /BINDING_LOST/);
  assert.equal(existsSync(socketPath(".")), false);
  app.listen(port, "127.0.0.1");
  await once(app, "listening");
  lose = "publish";
  await assert.rejects(managed(file));
  assert.deepEqual(
    events.filter((op) => op !== "heartbeat"),
    ["publish", "stop", "publish", "stop", "publish", "stop"],
  );
});

// These checks share the two fixed loopback ports with the connector.
// Register them in the same test process for sequential execution.
// Load the connector with a private temporary HOME. No test may bind or
// replace sockets in the operator's real registry.
const sandbox = mkdtempSync(join(tmpdir(), "i-"));
const previousHome = process.env.HOME;
process.env.HOME = sandbox;
const { socketPath } = await import("./registry.js");
if (previousHome === undefined) delete process.env.HOME;
else process.env.HOME = previousHome;
after(() => rmSync(sandbox, { recursive: true, force: true }));
await import("./transport-checks.js");
await import("./provider/start-checks.js");

test("journal publishes before admission, enforces stop after crash and fences reused names", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "p-"));
  const env = { HOME: home, PATH: "/bin:/usr/bin:/usr/sbin" };
  const app = http.createServer().listen(0, "127.0.0.1");
  await once(app, "listening");
  let child;
  t.after(() => {
    if (child?.exitCode === null && !child.signalCode) child.kill();
    app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  const file = join(home, "owner.json");
  writeFileSync(
    file,
    JSON.stringify({
      team: "fixture",
      services: [
        {
          name: "demo",
          port: app.address().port,
          pid: process.pid,
          host: "demo.example.test",
          root: process.cwd(),
          seconds: 300,
          reviewers: ["a@example.test"],
          aud: "b".repeat(64),
        },
      ],
    }),
    { mode: 0o600 },
  );
  async function start() {
    child = spawn(process.execPath, [cli, "serve", file], { env });
    const result = await Promise.race([
      once(child.stdout, "data"),
      once(child, "exit"),
    ]);
    assert.match(String(result[0]), /ready/);
  }
  const run = async (...args) =>
    JSON.parse(
      (
        await promisify(execFile)(process.execPath, [cli, ...args], {
          env,
        }).catch((e) => e)
      ).stdout,
    );
  await start();
  const first = (await run("publish", "demo")).lifecycle;
  assert.equal(first.cleanup, "active");
  assert.equal((await run("update", "demo")).lifecycle.id, first.id);
  assert.deepEqual(await run("suspend", "demo"), { error: "STALE_GENERATION" });
  const local = (await run("check", "demo")).lifecycle;
  assert.equal(local.exposure, "local");
  child.kill("SIGKILL");
  await once(child, "exit");
  await start();
  const second = (await run("publish", "demo")).lifecycle;
  assert.notEqual(first.id, second.id);
  assert.deepEqual(await run("suspend", "demo", first.id, first.generation), {
    error: "STALE_GENERATION",
  });
  assert.equal((await run("get", "demo")).state, "published");
  assert.equal((await run("inspect", first.id)).cleanup, "verified");
  assert.equal(
    (await run("cleanup", second.id, second.generation, "--apply")).lifecycle
      .cleanup,
    "pending",
  );
  const stopped = await run("get", "demo");
  assert.equal(stopped.state, "stopped");
  assert.equal((await run("inspect", local.id)).cleanup, "active");
  assert.equal(stopped.lifecycle.cleanup, "verified");
  assert.deepEqual(
    stopped.lifecycle.resources.find((r) => r.kind === "application").outcome,
    "retained",
  );
  assert.equal(app.listening, true);
  child.kill();
  await once(child, "exit");
});

test("v1 device stop reports local detach only after real gateway close", async (t) => {
  const { managed } = await import("./device.js");
  const { generateKeyPair, exportSPKI } = await import("jose");
  const { publicKey } = await generateKeyPair("ES256");
  const app = http.createServer().listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(() => app.close());
  const file = join(sandbox, "device-v1.json");
  const device = crypto.randomUUID();
  writeFileSync(
    file,
    JSON.stringify({
      management: "control.example.test",
      previewDomain: "preview.example.test",
      token: "z".repeat(43),
      device,
      publicKey: await exportSPKI(publicKey),
      service: {
        name: "v1",
        pid: process.pid,
        branch: "main",
        root: process.cwd(),
        port: app.address().port,
        seconds: 300,
      },
    }),
    { mode: 0o600 },
  );
  const id = crypto.randomUUID(),
    generation = crypto.randomUUID(),
    expires = Math.floor(Date.now() / 1000) + 300;
  const now = new Date().toISOString();
  const receipt = (state) => ({
    version: 1,
    id,
    generation,
    purpose: "live-review",
    exposure: "managed",
    binding: null,
    desired: state === "active" ? "active" : "stopped",
    access: state === "active" ? "unverified" : "revoked",
    cleanup: state,
    reason: state === "active" ? null : "stopped",
    nextAction:
      state === "active" ? "stop" : state === "pending" ? "retry" : "none",
    createdAt: now,
    observedAt: now,
    expires: new Date(expires * 1000).toISOString(),
    retryAt: null,
    resources: ["route", "device-binding"].map((kind) => ({
      kind,
      id: kind === "route" ? id : generation,
      ownership: "exclusive",
      outcome: state === "verified" ? "released" : state,
    })),
  });
  const events = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const action = url.split("/").pop();
    const body = JSON.parse(options.body);
    events.push(action);
    if (action === "publish")
      return Response.json({
        id,
        generation,
        host: id + ".preview.example.test",
        expires,
        routed: false,
        lifecycle: receipt("active"),
      });
    if (action === "heartbeat") {
      assert.deepEqual(body, { id, generation, healthy: false });
      return Response.json({ expires, routed: false });
    }
    assert.deepEqual(body, { id, generation });
    if (action === "stop")
      return Response.json({ stopped: true, lifecycle: receipt("pending") });
    assert.equal(action, "detached");
    assert.equal(existsSync(socketPath(".")), false);
    const probe = http.createServer().listen(48971, "127.0.0.1");
    await once(probe, "listening");
    probe.close();
    assert.equal(app.listening, true);
    return Response.json({ detached: true, lifecycle: receipt("verified") });
  });
  const stop = await managed(file);
  const result = await stop();
  assert.deepEqual(result.lifecycle, receipt("verified"));
  assert.deepEqual(await stop(), result);
  assert.deepEqual(events, ["publish", "heartbeat", "stop", "detached"]);
  assert.equal(app.listening, true);
});
