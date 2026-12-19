import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { generateKeyPair, SignJWT } from "jose";
import { WebSocket, WebSocketServer } from "ws";
import { authorizeDevice, leaseResult } from "./device.js";
import { gateway } from "./gateway.js";
import { register } from "./registry.js";

const host = "live.preview.example";
const origin = "https://" + host;
const next = "/_next/hmr";
const vite = "/?token=" + randomBytes(16).toString("base64url");

async function fixture(t, hmr) {
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const config = { management: "control.example", device: randomUUID() };
  const publication = { id: randomUUID(), host };
  const app = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(app, "listening");
  const connections = [];
  app.on("connection", (socket, req) => {
    connections.push(socket);
    socket.on("error", () => {});
    for (const name of [
      "cookie",
      "authorization",
      "x-preview-grant",
      "cf-access-jwt-assertion",
    ])
      assert.equal(req.headers[name], undefined);
    assert.equal(req.headers.origin, "http://127.0.0.1:" + app.address().port);
    socket.send("ready");
    socket.on("message", (body, binary) => socket.send(body, { binary }));
  });
  const route = await register({
    name: "app",
    host,
    hmr,
    root: process.cwd(),
    pid: process.pid,
    port: app.address().port,
    seconds: 60,
    reviewers: ["device"],
  });
  await route.action("publish");
  const hooks = {};
  const used = new Set();
  const live = new Map();
  async function mint({
    target = hmr === "vite" ? vite : next,
    method = "WEBSOCKET",
    bytes = 65536,
    ttl = 15,
    wrongDevice = false,
  } = {}) {
    const issued = Math.floor(Date.now() / 1000);
    const expires = issued + ttl;
    const token = await new SignJWT({
      bytes,
      generation: 1,
      method,
      host,
      targetHash: createHash("sha256").update(target).digest("hex"),
    })
      .setProtectedHeader({ alg: "ES256", typ: "JWT" })
      .setJti(randomUUID())
      .setIssuedAt(issued)
      .setExpirationTime(expires)
      .setIssuer("https://" + config.management)
      .setAudience(wrongDevice ? randomUUID() : config.device)
      .setSubject(publication.id)
      .sign(privateKey);
    live.set(token, { id: publication.id, expires, bytes });
    return token;
  }
  const redeem = async (action, data) => {
    assert.equal(action, "redeem");
    assert.equal(data.method, "WEBSOCKET");
    if (used.has(data.token) || !live.has(data.token)) throw Error("denied");
    used.add(data.token);
    await hooks.redeem?.();
    return live.get(data.token);
  };
  const proxy = gateway([route], null, (token, req) =>
    authorizeDevice(config, publication, publicKey, redeem, token, req),
  );
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const clients = [];
  t.after(() => {
    route.stop();
    for (const socket of [...connections, ...clients]) socket.terminate();
    proxy.closeAllConnections();
    proxy.close();
    app.close();
  });
  function connect(
    token,
    {
      path = hmr === "vite" ? vite : next,
      source = origin,
      destination = host,
      protocol = hmr === "vite" ? "vite-hmr" : null,
    } = {},
  ) {
    const client = new WebSocket(
      "ws://127.0.0.1:" + proxy.address().port + path,
      protocol ? [protocol] : [],
      {
        origin: source,
        headers: {
          host: destination,
          cookie: "fixture",
          authorization: "fixture",
          "cf-access-jwt-assertion": "fixture",
          "x-preview-grant": token,
        },
        handshakeTimeout: 4000,
      },
    );
    client.on("error", () => {});
    clients.push(client);
    return client;
  }
  return { connect, mint, route, used, connections, hooks };
}
const denied = async (client) => assert.rejects(once(client, "open"));
async function ready(client) {
  const [message] = await once(client, "message");
  assert.equal(String(message), "ready");
}
test("managed doctor and update distinguish a published link from an occupied HMR connection", async (t) => {
  const { route, connect, mint, used, connections } = await fixture(t, "vite");
  const status = {
    name: "app",
    managed: true,
    state: "published",
    url: origin,
    remoteHealth: "unverified",
  };
  const read = (op) => leaseResult(status, op, 0, Date.now(), route);
  const idle = read("doctor");
  assert.equal(idle.hotReload?.device, "idle");
  assert.equal(idle.hotReload.framework, "vite");
  assert.equal(idle.hotReload.maxSeconds, 15);
  assert.match(idle.hotReload.nextAction, /save.*reload once/i);
  assert.deepEqual(read("update"), idle);
  for (const op of ["get", "publish", "share"])
    assert.deepEqual(read(op), status);
  assert.equal(used.size, 0);
  const {
    connections: otherSockets,
    used: otherUses,
    route: other,
  } = await fixture(t);
  const off = leaseResult(status, "doctor", 0, Date.now(), other);
  assert.equal(off.hotReload.device, "off");
  assert.equal(off.hotReload.framework, undefined);
  const client = connect(await mint());
  await ready(client);
  assert.deepEqual(leaseResult(status, "doctor", 0, Date.now(), other), off);
  assert.equal(otherSockets.length, 0);
  assert.equal(otherUses.size, 0);
  const busy = read("doctor");
  assert.equal(busy.hotReload.device, "occupied");
  assert.equal(busy.remoteHealth, "unverified");
  assert.equal(JSON.stringify(busy).includes(vite), false);
  assert.deepEqual(read("update"), busy);
  assert.equal(used.size, 1);
  const end = once(connections[0], "close");
  client.terminate();
  await end;
  assert.deepEqual(read("doctor"), idle);
  assert.equal(used.size, 1);
  assert.equal(status.hotReload, undefined);
  const expired = { ...status, entryExpires: new Date(1000).toISOString() };
  for (const op of ["doctor", "update"]) {
    const stale = leaseResult(expired, op, 0, 1000, route);
    assert.equal(stale.url, undefined);
    assert.equal(stale.hotReload, undefined);
    assert.equal(
      leaseResult(status, op, 2000, 1000, route).hotReload,
      undefined,
    );
  }
  assert.equal(
    leaseResult(expired, "doctor", 0, 1000, route).state,
    "unrouted",
  );
  assert.equal(
    leaseResult(expired, "update", 0, 1000, route).error,
    "UNROUTED",
  );
});

test("managed WebSockets stay disabled without device opt-in", async (t) => {
  const { mint, connect, used, connections } = await fixture(t);
  await denied(connect(await mint()));
  assert.equal(used.size, 0);
  assert.equal(connections.length, 0);
});
for (const framework of ["vite", "next"])
  test(
    framework +
      " requires its exact path, origin, subprotocol and a fresh socket grant",
    { timeout: 12000 },
    async (t) => {
      const { mint, connect, used, connections, route } = await fixture(
        t,
        framework,
      );
      const token = await mint();
      for (const opts of [
        { source: "https://other.example" },
        { destination: "other.example" },
        { protocol: framework === "vite" ? null : "vite-hmr" },
        { path: framework === "vite" ? vite + "&extra=yes" : next + "?x=1" },
        { path: framework === "vite" ? next : vite },
      ]) {
        await denied(connect(token, opts));
      }
      for (const bad of [
        { target: "/different" },
        { method: "GET" },
        { wrongDevice: true },
        { bytes: 65537 },
        { ttl: 60 },
        { ttl: -1 },
      ]) {
        await denied(connect(await mint(bad)));
      }
      await denied(connect("invalid"));
      assert.equal(used.size, 0);
      assert.equal(connections.length, 0);
      const client = connect(token);
      await ready(client);
      assert.equal(client.protocol, framework === "vite" ? "vite-hmr" : "");
      await denied(connect(await mint()));
      assert.equal(connections.length, 1);
      const reply = once(client, "message");
      client.send("edit");
      assert.equal(String((await reply)[0]), "edit");
      const ended = once(connections[0], "close");
      client.terminate();
      await ended;
      await denied(connect(token));
      const fresh = connect(await mint());
      await ready(fresh);
      const closed = once(fresh, "close");
      route.stop();
      await closed;
      assert.equal(used.size, 2);
    },
  );
test(
  "signed expiry interrupts an idle socket",
  { timeout: 10000 },
  async (t) => {
    const { mint, connect } = await fixture(t, "next");
    const client = connect(await mint({ ttl: 5 }));
    await ready(client);
    await once(client, "close");
  },
);
test(
  "an echo crossing the combined directional budget is never delivered",
  { timeout: 6000 },
  async (t) => {
    const { mint, connect } = await fixture(t, "vite");
    const client = connect(await mint());
    await ready(client);
    let messages = 0;
    client.on("message", () => messages++);
    const reply = once(client, "message");
    client.send(Buffer.alloc(32765));
    assert.equal((await reply)[0].length, 32765);
    const closed = once(client, "close");
    client.send("x");
    await closed;
    assert.equal(messages, 1);
  },
);

test(
  "a route stopped during redemption never reaches the application",
  { timeout: 9000 },
  async (t) => {
    const { mint, connect, route, connections, hooks } = await fixture(
      t,
      "next",
    );
    const reached = Promise.withResolvers(),
      resume = Promise.withResolvers();
    hooks.redeem = () => {
      reached.resolve();
      return resume.promise;
    };
    const pending = denied(connect(await mint()));
    await reached.promise;
    await denied(connect(await mint()));
    route.stop();
    resume.resolve();
    await pending;
    assert.equal(connections.length, 0);
  },
);
test(
  "managed HMR limits the total number of messages in both directions",
  { timeout: 10000 },
  async (t) => {
    const { mint, connect } = await fixture(t, "next");
    const client = connect(await mint());
    await ready(client);
    for (let i = 0; i < 63; i++) {
      const reply = once(client, "message");
      client.send("x");
      await reply;
    }
    let messages = 0;
    client.on("message", () => messages++);
    const closed = once(client, "close");
    client.send("x");
    await closed;
    assert.equal(messages, 0);
  },
);
test(
  "managed HMR cannot attach to an immutable review",
  { timeout: 7000 },
  async (t) => {
    const { mint, connect, route, used, connections } = await fixture(
      t,
      "next",
    );
    route.render = () => {};
    await denied(connect(await mint()));
    assert.equal(used.size, 0);
    assert.equal(connections.length, 0);
  },
);

test(
  "an oversized inbound frame never reaches the app",
  { timeout: 10000 },
  async (t) => {
    const { mint, connect, connections } = await fixture(t, "next");
    const client = connect(await mint());
    await ready(client);
    let forwarded = false;
    connections[0].on("message", () => {
      forwarded = true;
    });
    const closed = once(client, "close");
    client.send(Buffer.alloc(65537));
    await closed;
    assert.equal(forwarded, false);
  },
);
