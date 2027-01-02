import { after, test } from "node:test";
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import {
  readFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function ownerFixture(t, seconds = 180) {
  const home = mkdtempSync(join(tmpdir(), "p-"));
  const options = { env: { HOME: home, PATH: "/bin:/usr/bin:/usr/sbin" } };
  const app = http
    .createServer((req, res) => res.end("workshop"))
    .listen(0, "127.0.0.1");
  await once(app, "listening");
  let child;
  t.after(async () => {
    if (child?.exitCode === null && !child.signalCode) {
      child.kill();
      await once(child, "exit");
    }
    app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const path = join(home, "owner.json");
  const settings = {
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
        seconds,
      },
    ],
  };
  const save = () =>
    writeFileSync(path, JSON.stringify(settings), { mode: 0o600 });
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  async function start(...args) {
    save();
    child = spawn(process.execPath, [...args, cli, "serve", path], options);
    const result = await Promise.race([
      once(child.stdout, "data"),
      once(child, "exit"),
    ]);
    assert.match(String(result[0]), /ready/);
    return child;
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
  return { app, settings, save, start, run, home, cli, path, options };
}

async function assertListener(child, port) {
  const { stdout } = await promisify(execFile)("lsof", [
    "-nP",
    "-a",
    "-p",
    String(child.pid),
    "-iTCP",
    "-sTCP:LISTEN",
    "-Fn",
  ]);
  assert.deepEqual(
    stdout.split("\n").filter((line) => line.startsWith("n")),
    ["n127.0.0.1:" + port],
  );
}

test("self-hosted gateway defaults to IPv4 loopback on 48971", async (t) => {
  const { start } = await ownerFixture(t);
  await assertListener(await start(), 48971);
});

test("self-hosted gateway accepts only an unreserved integer listen port distinct from every app", async (t) => {
  const { config } = await import("./registry.js");
  const { settings } = await ownerFixture(t);
  const service = settings.services[0];
  service.port = 3000;
  settings.services.push({
    ...service,
    name: "b",
    host: "b.example.org",
    aud: "b".repeat(64),
    port: 3001,
  });
  for (const listen of [1024, 48980, 65535])
    assert.equal(config.parse({ ...settings, listen }).listen, listen);
  for (const listen of [1023, 48972, 3000, 3001, 65536, 1024.5, "48980", null])
    assert.equal(config.safeParse({ ...settings, listen }).success, false);
  assert.equal(
    config.safeParse({ ...settings, address: "127.0.0.1" }).success,
    false,
  );
});

async function freeGatewayPort(preferred = 0) {
  const probe = http.createServer().listen(preferred, "127.0.0.1");
  try {
    await once(probe, "listening");
  } catch (error) {
    if (preferred && error.code === "EADDRINUSE") return freeGatewayPort();
    throw error;
  }
  const { port } = probe.address();
  await probe[Symbol.asyncDispose]();
  return [48971, 48972].includes(port) ? freeGatewayPort() : port;
}

test(
  "self-hosted gateway serves an authorized request only on the configured loopback port",
  { timeout: 15000 },
  async (t) => {
    const { exportJWK, generateKeyPair, SignJWT } = await import("jose");
    const { text } = await import("node:stream/consumers");
    const { settings, start, run, home } = await ownerFixture(t);
    settings.listen = await freeGatewayPort(48980);
    t.diagnostic("loopback port " + settings.listen);
    const [service] = settings.services;
    const issuer = "https://" + settings.team + ".cloudflareaccess.com";
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const stub = join(home, "access.mjs");
    writeFileSync(
      stub,
      `globalThis.fetch = async url => {
    if (String(url) !== "${issuer}/cdn-cgi/access/certs") throw Error("Unexpected fetch");
    return Response.json({keys: [${JSON.stringify(await exportJWK(publicKey))}]});
  };`,
    );
    const child = await start("--import", stub);
    await assertListener(child, settings.listen);
    assert.equal((await run("publish")).state, "published");
    const token = await new SignJWT({ email: service.reviewers[0] })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(issuer)
      .setAudience(service.aud)
      .setSubject("trial")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    async function request(headers) {
      const req = http.get({
        hostname: "127.0.0.1",
        port: settings.listen,
        headers: { host: service.host, ...headers },
      });
      const [res] = await once(req, "response");
      return [res.statusCode, await text(res)];
    }
    assert.deepEqual(await request(), [403, ""]);
    assert.deepEqual(await request({ "cf-access-jwt-assertion": token }), [
      200,
      "workshop",
    ]);
  },
);

test(
  "self-hosted gateway refuses a listen change on reload without rebinding",
  { timeout: 15000 },
  async (t) => {
    const { settings, save, start, run } = await ownerFixture(t);
    const port = (settings.listen = await freeGatewayPort());
    const child = await start();
    assert.equal((await run("publish")).state, "published");
    settings.listen = await freeGatewayPort();
    save();
    child.kill("SIGHUP");
    for (let attempt = 0; attempt < 20; attempt++) {
      if ((await run("get")).state === "stopped") break;
    }
    assert.equal((await run("get")).state, "stopped");
    await assert.rejects(
      run("publish"),
      (e) => JSON.parse(e.stdout).error === "NOT_AUTHORIZED",
    );
    await assertListener(child, port);
  },
);

test(
  "a second gateway on another port cannot replace live IPC or retire the published generation",
  { timeout: 15000 },
  async (t) => {
    const { settings, start, run, save, cli, path, options } =
      await ownerFixture(t);
    settings.listen = await freeGatewayPort();
    await start();
    const published = await run("publish");
    assert.equal(published.state, "published");
    settings.listen = await freeGatewayPort();
    save();
    await assert.rejects(
      promisify(execFile)(process.execPath, [cli, "serve", path], {
        ...options,
        timeout: 5000,
      }),
      (e) => e.code === 1 && JSON.parse(e.stdout).error === "START_FAILED",
    );
    const current = await run("get");
    assert.equal(current.state, "published");
    assert.equal(current.lifecycle.generation, published.lifecycle.generation);
  },
);

test(
  "expiry, abrupt connector death, restart and offline service",
  { timeout: 25000 },
  async (t) => {
    const { app, start, run } = await ownerFixture(t, 1);
    let child = await start();
    assert.equal((await run("publish")).state, "published");
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal((await run("get")).state, "stopped");
    await run("publish");
    child.kill("SIGKILL");
    await once(child, "exit");
    child = await start();
    assert.equal((await run("get")).state, "stopped");
    app.close();
    assert.equal((await run("get")).state, "offline");
    assert.equal((await run("suspend")).state, "suspended");
    child.kill();
    await once(child, "exit");
    child = await start();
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

async function managedFixture() {
  const target = new URL("./device.js?route-stop", import.meta.url).href;
  const fixture = new URL("./scripts/route-fixture.js", import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (
        context.parentURL === target &&
        ["./registry.js", "./transport.js"].includes(specifier)
      )
        return { shortCircuit: true, url: fixture };
      return next(specifier, context);
    },
  });
  const { managed: connect } = await import(target).finally(() =>
    hooks.deregister(),
  );
  const { retire, tunnel } = await import(fixture);
  return { connect, retire, tunnel };
}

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
    testingTunnel = false,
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
      assert.equal(data.healthy, testingTunnel);
      if (lose === "heartbeat") app.close();
      return Response.json({ expires, routed: true });
    }
    return Response.json({ stopped: true });
  });
  assert.ok(socketPath(".").startsWith(sandbox + "/"));
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  const env = { HOME: sandbox, PATH: "/bin:/usr/bin:/usr/sbin" };
  const run = async (args, cwd = process.cwd()) => {
    const result = await promisify(execFile)(process.execPath, [cli, ...args], {
      env,
      cwd,
    }).catch((error) => error);
    return JSON.parse(result.stdout);
  };
  const stop = await managed(file);
  try {
    assert.deepEqual(events, ["publish", "heartbeat"]);
    await assert.rejects(managed(file), { code: "EADDRINUSE" });
    assert.equal(events.length, 2);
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
    assert.deepEqual(await run(["doctor"]), { services: [info] });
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
  // A concurrent gateway request can retire only the registry route while
  // the tunnel probe succeeds. Keep the real registry, IPC and journal.
  const { connect, retire, tunnel } = await managedFixture();
  const config = JSON.parse(readFileSync(file, "utf8"));
  const paired = join(dir, "tunnel.json");
  config.tunnel = { binary: "/usr/bin/cloudflared", sha256: "1".repeat(64) };
  writeFileSync(paired, JSON.stringify(config), { mode: 0o600 });
  testingTunnel = true;
  for (const probe of [1, 2, 3]) {
    let checks = 0;
    tunnel.ready = async () => {
      if (++checks === probe) retire();
      return true;
    };
    const start = events.length;
    if (probe === 3) {
      const stop = await connect(paired);
      try {
        assert.deepEqual(await run(["update", "app"]), {
          error: "UNAVAILABLE",
        });
      } finally {
        await stop();
      }
    } else {
      await assert.rejects(
        connect(paired).then((stop) => stop()),
        probe === 1 ? /SERVICE_OFFLINE/ : /BINDING_LOST/,
      );
    }
    assert.equal(checks, probe);
    assert.deepEqual(
      events.splice(start),
      probe === 1 ? ["publish", "stop"] : ["publish", "heartbeat", "stop"],
    );
    assert.equal(existsSync(socketPath(".")), false);
  }
  const port = app.address().port;
  testingTunnel = false;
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

test(
  "LOCAL_SYNTHETIC: restarting the managed connector requires fresh SSE and WebSocket grants",
  { timeout: 30000 },
  async (t) => {
    const { generateKeyPair, exportSPKI, SignJWT } = await import("jose");
    const { createHash } = await import("node:crypto");
    const { WebSocket, WebSocketServer } = await import("ws");
    const { identity } = await import("./registry.js");
    const { history } = await import("./lifecycle.js");
    const { connect, tunnel } = await managedFixture();
    tunnel.ready = async () => true;

    // A paired live service requires a real branch, including on detached CI.
    const cwd = process.cwd();
    process.chdir(mkdtempSync(join(sandbox, "stream-")));
    let stop;
    const hits = [];
    let sequence = 0;
    const app = http.createServer((req, res) => {
      hits.push(req.url);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: " + ++sequence + "\n\n");
    });
    const hmr = new WebSocketServer({ server: app, path: "/_next/hmr" });
    hmr.on("connection", (socket, req) => {
      hits.push(req.url);
      socket.send("ready");
    });
    t.after(async () => {
      try {
        await stop?.();
      } finally {
        for (const socket of hmr.clients) socket.terminate();
        hmr.close();
        app.closeAllConnections();
        app.close();
        process.chdir(cwd);
      }
    });
    await promisify(execFile)("git", ["init", "-q", "-b", "main"]);
    app.listen(0, "127.0.0.1");
    await once(app, "listening");
    const service = {
      name: "stream",
      hmr: "next",
      branch: "main",
      root: process.cwd(),
      port: app.address().port,
      pid: process.pid,
      seconds: 300,
    };
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const device = crypto.randomUUID();
    const file = join(sandbox, "stream.json");
    writeFileSync(
      file,
      JSON.stringify({
        management: "control.example.test",
        previewDomain: "preview.example.test",
        device,
        service,
        token: "x".repeat(43),
        publicKey: await exportSPKI(publicKey),
        generation: await identity(service),
        tunnel: { binary: "/usr/bin/cloudflared", sha256: "1".repeat(64) },
      }),
      { mode: 0o600 },
    );

    // Only the control service and tunnel are simulated. A stale grant must
    // fail in the connector, before redemption or contact with the app.
    let pub,
      generation = 0;
    const grants = new Map();
    const redeemed = [];
    t.mock.method(globalThis, "fetch", async (url, { body }) => {
      const action = url.split("/").pop();
      if (action === "publish") {
        generation++;
        const id = crypto.randomUUID();
        pub = {
          id,
          host: id + ".preview.example.test",
          expires: Math.floor(Date.now() / 1000) + 300,
          routed: true,
        };
        return Response.json(pub);
      }
      if (action === "heartbeat")
        return Response.json({ expires: pub.expires, routed: true });
      if (action === "stop") return Response.json({ stopped: true });
      assert.equal(action, "redeem");
      const { token, method } = JSON.parse(body);
      redeemed.push(method);
      const grant = grants.get(token);
      if (!grants.delete(token)) return new Response(null, { status: 403 });
      return Response.json(grant);
    });
    async function mint(method) {
      const target = method === "GET" ? "/events" : "/_next/hmr";
      const expires = Math.floor(Date.now() / 1000) + 15;
      const bytes = 65536;
      const token = await new SignJWT({
        method,
        generation,
        bytes,
        host: pub.host,
        targetHash: createHash("sha256").update(target).digest("hex"),
      })
        .setProtectedHeader({ alg: "ES256", typ: "JWT" })
        .setIssuer("https://control.example.test")
        .setAudience(device)
        .setSubject(pub.id)
        .setJti(crypto.randomUUID())
        .setIssuedAt()
        .setExpirationTime(expires)
        .sign(privateKey);
      grants.set(token, { id: pub.id, expires, bytes });
      return token;
    }
    const headers = (token) => ({ host: pub.host, "x-preview-grant": token });
    async function events(token) {
      const req = http.get({
        hostname: "127.0.0.1",
        port: 48971,
        path: "/events",
        headers: { ...headers(token), accept: "text/event-stream" },
      });
      const [res] = await once(req, "response");
      return res;
    }
    function socket(token) {
      return new WebSocket("ws://127.0.0.1:48971/_next/hmr", {
        origin: "https://" + pub.host,
        headers: headers(token),
        handshakeTimeout: 4000,
      });
    }
    const pair = async () => ({
      get: await mint("GET"),
      ws: await mint("WEBSOCKET"),
    });
    async function openPair(tokens, number) {
      const stream = await events(tokens.get);
      assert.equal(stream.statusCode, 200);
      assert.equal(stream.headers["content-type"], "text/event-stream");
      assert.equal(
        String((await once(stream, "data"))[0]),
        "data: " + number + "\n\n",
      );
      const client = socket(tokens.ws);
      assert.equal(String((await once(client, "message"))[0]), "ready");
      return { stream, client };
    }
    const active = () =>
      history(service.root).find((r) => r.desired === "active").generation;
    stop = await connect(file);
    const first = active();
    const used = await pair();
    const { stream, client } = await openPair(used, 1);
    // Unused grants distinguish publication rejection from single-use rejection.
    const unused = await pair();
    const closed = Promise.all([
      once(stream, "aborted"),
      once(client, "close"),
    ]);
    assert.equal((await stop()).state, "stopped");
    await closed;
    assert.equal(stream.complete, false);
    stop = await connect(file);
    assert.notEqual(active(), first);
    for (const tokens of [used, unused]) {
      const denied = await events(tokens.get);
      assert.equal(denied.statusCode, 403);
      denied.resume();
      await assert.rejects(once(socket(tokens.ws), "open"), {
        code: "ECONNRESET",
      });
    }
    assert.ok(grants.get(unused.get).expires * 1000 > Date.now());
    assert.deepEqual(redeemed, ["GET", "WEBSOCKET"]);
    assert.deepEqual(hits, ["/events", "/_next/hmr"]);
    await openPair(await pair(), 2);
    assert.deepEqual(redeemed, ["GET", "WEBSOCKET", "GET", "WEBSOCKET"]);
    assert.deepEqual(hits, ["/events", "/_next/hmr", "/events", "/_next/hmr"]);
  },
);

test("a lost connector reply does not imply an absent connector", async (t) => {
  const cwd = mkdtempSync(join(sandbox, "work-"));
  const path = socketPath(cwd);
  assert.ok(path.startsWith(sandbox + "/"));
  mkdirSync(join(sandbox, ".preview-local"), { recursive: true, mode: 0o700 });
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  const stop = () =>
    promisify(execFile)(process.execPath, [cli, "stop", "app"], {
      cwd,
      env: { HOME: sandbox, PATH: "/bin:/usr/bin:/usr/sbin" },
    });
  await assert.rejects(
    stop(),
    (e) =>
      e.code === 1 &&
      JSON.parse(e.stdout).error === "NO_CONNECTOR_FOR_WORKTREE",
  );
  const received = [];
  const connector = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    received.push(JSON.parse(body));
    res.destroy();
  });
  t.after(() => connector.close());
  connector.listen(path);
  await once(connector, "listening");
  await assert.rejects(
    stop(),
    (e) => e.code === 1 && JSON.parse(e.stdout).error === "UNAVAILABLE",
  );
  assert.deepEqual(received, [{ op: "stop", name: "app" }]);
  assert.ok(connector.listening);
});

test("suspended review follows durable withdrawal across named CLI and MCP calls", async (t) => {
  assert.ok(socketPath(".").startsWith(sandbox + "/"));
  const journal = await import("./lifecycle.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } =
    await import("@modelcontextprotocol/sdk/client/stdio.js");
  const app = http.createServer().listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(() => app.close());
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  const env = { HOME: sandbox, PATH: "/bin:/usr/bin:/usr/sbin" };
  const root = process.cwd(),
    name = "review-receipt",
    host = name + ".example.test";
  const file = join(sandbox, "review-fixture.json");
  writeFileSync(
    file,
    JSON.stringify({
      team: "fixture",
      services: [
        {
          name,
          root,
          host,
          aud: "e".repeat(64),
          reviewers: ["viewer@example.test"],
          pid: process.pid,
          port: app.address().port,
          seconds: 300,
        },
      ],
    }),
    { mode: 0o600 },
  );
  async function startFixture() {
    const child = spawn(process.execPath, [cli, "serve", file], { env });
    t.after(async () => {
      if (child.exitCode === null && !child.signalCode) {
        const done = once(child, "exit");
        child.kill();
        await done;
      }
    });
    const ready = await Promise.race([
      once(child.stdout, "data"),
      once(child, "exit"),
    ]);
    assert.match(String(ready[0]), /ready/);
    return child;
  }
  const firstChild = await startFixture();
  const run = async (...args) =>
    JSON.parse(
      (await promisify(execFile)(process.execPath, [cli, ...args], { env }))
        .stdout,
    );
  const client = new Client({ name: "fixture", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [cli, "mcp"],
      env,
    }),
  );
  t.after(() => client.close());
  const tool = async (op, args = {}) =>
    (await client.callTool({ name: "preview_" + op, arguments: args }))
      .structuredContent;
  const {
    url,
    lifecycle: { id, generation },
  } = await run("publish", name);
  const diagnosis = await run("doctor");
  assert.equal(diagnosis.services[0].state, "published");
  assert.equal(diagnosis.services[0].remoteHealth, "unverified");
  const { browserPolicy } = diagnosis;
  assert.equal(browserPolicy.inlineScripts, false);
  assert.equal(browserPolicy.dataImages, false);
  assert.match(browserPolicy.contentSecurityPolicy, /^default-src 'self';/);
  assert.match(browserPolicy.nextAction, /same-origin/);
  const mcpDiagnosis = await tool("doctor");
  assert.deepEqual(mcpDiagnosis.browserPolicy, browserPolicy);
  assert.equal(mcpDiagnosis.services[0].lifecycle.generation, generation);
  assert.equal((await run("list")).browserPolicy, undefined);
  const key = {
    root,
    name,
    id,
    generation,
    url,
    provider: "gitlab",
    projectId: "12",
    botId: 42,
    number: 9,
    head: "d".repeat(40),
  };
  journal.bindReview(key);
  journal.publishingNote(key);
  // A provider acknowledges a note after local suspension. The separate
  // review job can later verify withdrawal without restarting the connector.
  journal.requestSuspension(key);
  await run("suspend", name, id, generation);
  journal.publishedNote(key, 45);
  async function check(cleanup, outcome) {
    const receipt = await run("inspect", id);
    assert.equal(receipt.access, "revoked");
    assert.equal(receipt.cleanup, cleanup);
    assert.equal(
      receipt.resources.find((r) => r.kind === "review").outcome,
      outcome,
    );
    assert.deepEqual(await tool("inspect", { id }), receipt);
    const { name: service, ...lifecycle } = receipt;
    assert.equal(service, name);
    const expected = { name, state: "suspended", lifecycle };
    assert.deepEqual(await run("get", name), expected);
    assert.deepEqual(await tool("get", { name }), expected);
    assert.deepEqual(await tool("list"), { services: [expected] });
  }
  await check("pending", "pending");
  const exited = once(firstChild, "exit");
  assert.equal(firstChild.kill("SIGKILL"), true);
  await exited;
  const secondChild = await startFixture();
  await check("pending", "pending");
  journal.confirmWithdrawal(key, 45);
  await check("verified", "released");
  const bound = { root, name, host, aud: "e".repeat(64) };
  assert.deepEqual(journal.retiredReview(bound), { id, generation });
  for (const change of [
    { root: sandbox },
    { name: "other" },
    { host: "other.example.test" },
    { revision: "d".repeat(40) },
  ])
    assert.deepEqual(journal.retiredReview({ ...bound, ...change }), {});
  assert.equal(
    journal.retiredReview({ ...bound, aud: "7".repeat(64) }),
    undefined,
  );
  for (const op of ["publish", "update", "share", "check"])
    assert.deepEqual(await tool(op, { name }), {
      error: "REVIEW_SUSPENDED",
    });
  // Compact only the disposable journal. A retired audience stays
  // suspended, and cannot report a receipt that is no longer retained.
  const now = Date.now;
  try {
    Date.now = () => now() + 86401000;
    journal.allocate(
      { root, name: "prune-trigger" },
      "local",
      Date.now() + 10000,
    );
  } finally {
    Date.now = now;
  }
  const unavailable = { name, state: "suspended", error: "NOT_AUTHORIZED" };
  async function pruned() {
    await assert.rejects(run("get", name), (error) => {
      assert.equal(error.code, 1);
      assert.deepEqual(JSON.parse(error.stdout), unavailable);
      return true;
    });
    assert.deepEqual(await tool("get", { name }), unavailable);
    assert.deepEqual(await tool("list"), { services: [unavailable] });
    assert.deepEqual(await tool("publish", { name }), {
      error: "REVIEW_SUSPENDED",
    });
  }
  await pruned();
  const done = once(secondChild, "exit");
  assert.equal(secondChild.kill("SIGTERM"), true);
  await done;
  await startFixture();
  await pruned();
  assert.ok(app.listening);
});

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
  // Hold the periodic observer so the named action must see cleanup itself.
  t.mock.timers.enable({ apis: ["setInterval"] });
  const stop = await managed(file);
  const journal = await import("./lifecycle.js");
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  const update = async () => {
    const result = await promisify(execFile)(
      process.execPath,
      [cli, "update", "v1"],
      {
        env: { HOME: sandbox, PATH: "/bin:/usr/bin:/usr/sbin" },
      },
    ).catch((error) => error);
    return JSON.parse(result.stdout);
  };
  let result;
  try {
    assert.throws(
      () => journal.cleanup(".", id, crypto.randomUUID(), true),
      /STALE_GENERATION/,
    );
    assert.deepEqual(await update(), { error: "UNROUTED" });
    journal.cleanup(".", id, generation, true);
    assert.deepEqual(await update(), { error: "UNAVAILABLE" });
  } finally {
    result = await stop();
  }
  assert.deepEqual(result.lifecycle, receipt("verified"));
  assert.deepEqual(await stop(), result);
  assert.deepEqual(events, ["publish", "heartbeat", "stop", "detached"]);
  assert.equal(app.listening, true);
});

test("Pages publication only exposes a pinned branded entry on a current authorized heartbeat", async () => {
  const { managedStatus, leaseResult } = await import("./device.js");
  const id = crypto.randomUUID();
  const cfg = {
    management: "app.example.com",
    previewDomain: "pages.dev",
    entryDomain: "review.example.net",
  };
  const pub = {
    id,
    host: id + ".pages.dev",
    expires: 200,
    routed: false,
    url: "https://other.example.com",
  };
  const ack = {
    expires: 200,
    routed: false,
    entryReady: true,
    entryExpires: 112,
    entryDomain: "other.example.com",
    url: pub.url,
  };
  const state = (
    changes = {},
    pairing = cfg,
    publication = pub,
    healthy = true,
    now = 100000,
  ) =>
    managedStatus(
      "app",
      publication,
      healthy,
      { ...ack, ...changes },
      190000,
      now,
      pairing,
    );
  const active = state();
  assert.equal(active.state, "published");
  assert.equal(active.url, "https://review.example.net/p/" + id);
  assert.equal(active.entryExpires, new Date(112000).toISOString());
  assert.equal(state({ entryExpires: 200 }).entryExpires, active.expires);
  assert.equal(active.remoteHealth, "unverified");
  for (const op of ["get", "publish", "share", "update"]) {
    assert.equal(leaseResult(active, op, 0, 111999).url, active.url);
    const stale = leaseResult(active, op, 0, 112000);
    assert.equal("url" in stale, false);
    if (op === "get") {
      assert.equal(stale.state, "unrouted");
      assert.equal(stale.expires, active.expires);
    } else assert.deepEqual(stale, { error: "UNROUTED" });
    assert.equal(leaseResult(active, op, 110000, 100000).url, undefined);
  }
  for (const result of [
    state({ entryExpires: undefined }),
    state({ entryExpires: "112" }),
    state({ entryExpires: 112.5 }),
    state({ entryExpires: 100 }),
    state({ entryExpires: 201 }),
    state({ entryReady: false }),
    state({ entryReady: undefined }),
    state({ entryReady: "true" }),
    state({ routed: true }),
    state({ routed: undefined }),
    state({}, cfg, pub, false),
    state({}, { ...cfg, entryDomain: undefined }),
    state({}, { ...cfg, entryDomain: "review.example.com" }),
    state({}, { ...cfg, entryDomain: "other.pages.dev" }),
    state({}, cfg, { ...pub, id: crypto.randomUUID() }),
    state({}, cfg, { ...pub, id: "bad", host: "bad.pages.dev" }),
    state({}, cfg, { ...pub, host: id + ".example.net" }),
    managedStatus(
      "app",
      pub,
      true,
      { expires: 200, routed: true },
      190000,
      100000,
    ),
  ]) {
    assert.equal(result.state, "unrouted");
    assert.equal("url" in result, false);
    assert.deepEqual(leaseResult(result, "share", 0), { error: "UNROUTED" });
  }
  assert.throws(() => state({ expires: 201 }), /INVALID_LEASE/);
  assert.throws(() => state({}, cfg, pub, true, 190000), /INVALID_LEASE/);
});

test("Pages startup refuses old settings and unsafe entry overrides before acquiring a lease", async (t) => {
  const { managed } = await import("./device.js");
  const dir = mkdtempSync(join(tmpdir(), "pair-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "device.json");
  const settings = {
    management: "app.example.com",
    previewDomain: "pages.dev",
    device: crypto.randomUUID(),
    token: "x".repeat(43),
    publicKey: "unused",
    service: {
      name: "sample",
      root: join(dir, "absent"),
      branch: "main",
      pid: 123,
      port: 8080,
      seconds: 60,
    },
  };
  for (const entryDomain of [
    undefined,
    "other.example.com",
    "nested.pages.dev",
  ]) {
    writeFileSync(file, JSON.stringify({ ...settings, entryDomain }), {
      mode: 0o600,
    });
    await assert.rejects(managed(file), /INVALID_BINDING/);
  }
  writeFileSync(
    file,
    JSON.stringify({ ...settings, entryDomain: "review.example.net" }),
    { mode: 0o600 },
  );
  await assert.rejects(managed(file), { code: "ENOENT" });
});

test("a suspended private assignment reports no authority and cannot extend the lease", async () => {
  const { managedStatus, leaseResult } = await import("./device.js");
  const id = crypto.randomUUID();
  const cfg = {
    management: "app.example.com",
    previewDomain: "pages.dev",
    entryDomain: "review.example.net",
  };
  const pub = {
    id,
    host: id + ".pages.dev",
    expires: 200,
    generation: crypto.randomUUID(),
  };
  const hold = {
    suspended: true,
    routed: false,
    entryReady: false,
    expires: 170,
    resumeBefore: 150,
  };
  const status = (ack = hold, now = 100000, prev) =>
    managedStatus("app", pub, true, ack, 190000, now, cfg, prev);
  assert.throws(
    () =>
      managedStatus(
        "app",
        { ...pub, expires: 400 },
        true,
        { ...hold, expires: 300, resumeBefore: 221 },
        390000,
        100000,
        cfg,
      ),
    /INVALID_LEASE/,
  );
  const first = status();
  assert.equal(first.state, "suspended");
  assert.equal(first.resumeBefore, new Date(150000).toISOString());
  assert.equal(first.expires, new Date(170000).toISOString());
  assert.equal(first.url, undefined);
  assert.equal(leaseResult(first, "get", 0, 149999).state, "suspended");
  for (const op of ["share", "publish", "update"])
    assert.deepEqual(leaseResult(first, op, 0, 149999), { error: "UNROUTED" });
  for (const input of [
    { routed: true },
    { entryReady: true },
    { suspended: false },
    { suspended: undefined },
    { resumeBefore: undefined },
    { resumeBefore: "150" },
    { resumeBefore: 171 },
    { resumeBefore: 100 },
    { expires: 201 },
    { url: "https://other.example.com" },
    { entryExpires: 125 },
  ])
    assert.throws(() => status({ ...hold, ...input }), /INVALID_LEASE/);
  assert.throws(
    () => status({ ...hold, resumeBefore: 151 }, 110000, first),
    /INVALID_LEASE/,
  );
  const live = {
    expires: 170,
    entryReady: true,
    routed: false,
    entryExpires: 160,
  };
  assert.throws(() => status(live, 150000, first), /INVALID_LEASE/);
  assert.equal(status(live, 149999, first).state, "published");
  assert.equal(status({ ...live, entryExpires: 171 }).url, undefined);
  assert.equal(
    status({ ...live, expires: 200, entryExpires: 199 }, 110000, first).expires,
    first.expires,
  );
  assert.throws(
    () => managedStatus("app", pub, false, hold, 190000, 100000, cfg),
    /INVALID_LEASE/,
  );
  assert.throws(
    () => managedStatus("app", pub, true, hold, 190000, 100000),
    /INVALID_LEASE/,
  );
});
