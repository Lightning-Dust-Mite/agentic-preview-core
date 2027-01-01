import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter, once } from "node:events";
import http from "node:http";
import net from "node:net";
import { generateKeyPair, SignJWT } from "jose";
import { register, config, selfHostedRetry } from "./registry.js";
import { gateway, access, connectedChecks, browserPolicy } from "./gateway.js";
async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return server.address().port;
}
test("real sockets, separate audiences, process pinning and selective cleanup", async (t) => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const team = "test";
  const issuer = "https://test.cloudflareaccess.com";
  const email = "review@example.org";
  const sign = (aud, who = email, exp = "1h") =>
    new SignJWT({ email: who })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(issuer)
      .setAudience(aud)
      .setIssuedAt()
      .setExpirationTime(exp)
      .setSubject("1")
      .sign(privateKey);
  let count = 0;
  const closed = [];
  function track(server) {
    closed.push(once(server, "close"));
    return listen(t, server);
  }
  async function app(name) {
    const port = await track(
      http.createServer((req, res) => {
        count++;
        res.setHeader("Set-Cookie", [
          "preview=private; Path=/; Secure",
          "management=overwrite; Domain=owner.invalid; Path=/; Secure",
        ]);
        res.end(JSON.stringify([name, req.url, Object.keys(req.headers)]));
      }),
    );
    return {
      name,
      host: name + ".example.org",
      root: process.cwd(),
      pid: process.pid,
      port,
      seconds: 180,
      aud: name.repeat(64),
      reviewers: [email],
    };
  }
  const a = await app("a"),
    b = await app("b");
  config.parse({ team, services: [a, b] });
  assert.throws(() =>
    config.parse({ team, services: [a, { ...b, aud: a.aud }] }),
  );
  await assert.rejects(register({ ...a, pid: 1 }));
  await assert.rejects(register({ ...a, root: "/" }));
  const first = await register(a),
    second = await register(b);
  const port = await track(gateway([first, second], access(team, publicKey)));
  // The three listener cleanup hooks run before this verification.
  t.after(async () => {
    await Promise.all(closed);
    assert.equal(first.connections.size + second.connections.size, 0);
  });
  const token = await sign(a.aud);
  function request(host = a.host, jwt = token, path = "/app", extra = {}) {
    return new Promise((resolve, reject) => {
      http
        .get(
          {
            hostname: "127.0.0.1",
            port,
            path,
            headers: {
              host,
              ...(jwt && {
                "cf-access-jwt-assertion": jwt,
                authorization: "private",
              }),
              cookie: "management=private; CF_Authorization=" + token,
              ...extra,
            },
          },
          (res) => {
            let data = "";
            res.on("data", (b) => (data += b));
            res.on("end", () => resolve([res.statusCode, data, res.headers]));
          },
        )
        .on("error", reject);
    });
  }
  assert.equal((await request())[0], 404);
  const start = await first.action("publish");
  assert.deepEqual(await first.action("publish"), start);
  await second.action("publish");
  for (const [expected, ...args] of [
    [404, "other.example.org"],
    // LOCAL_SYNTHETIC: even a valid assertion in a cookie grants no access.
    [403, a.host, null],
    [404, "owner.invalid"],
    [403, a.host, token, "/", { origin: "https://owner.invalid" }],
    [403, b.host],
    [403, a.host, "bad"],
    [403, a.host, await sign(a.aud, "stranger@example.org")],
    [403, a.host, await sign(a.aud, email, "-1h")],
    [400, a.host, token, "//example.org"],
    [400, a.host, token, "/%2e%2e/file"],
    [403, a.host, token, "/", { origin: "https://b.example.org" }],
  ]) {
    const [status, body, headers] = await request(...args);
    assert.equal(status, expected);
    assert.equal(body, "");
    assert.equal(headers["set-cookie"], undefined);
  }
  assert.equal(count, 0);
  const [status, data, headers] = await request(a.host, token, "/app", {
    origin: "https://" + a.host,
  });
  assert.equal(status, 200);
  assert.deepEqual(JSON.parse(data), ["a", "/app", ["connection", "host"]]);
  assert.equal(
    headers["content-security-policy"],
    browserPolicy.contentSecurityPolicy,
  );
  assert.equal(headers["set-cookie"], undefined);
  await first.action("stop");
  assert.equal((await request())[0], 404);
  assert.equal((await request(b.host, await sign(b.aud)))[0], 200);

  // Cross the whole-second issuance boundary without sleeping.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(2000);
  assert.equal((await first.action("publish")).state, "published");
  const [denied, body] = await request();
  assert.equal(denied, 403);
  assert.equal(body, "");
  assert.equal(count, 2);
  assert.equal((await request(a.host, await sign(a.aud)))[0], 200);
  first.stop();
  second.stop();
});
test("stop wins against a pending publication and removal prevents reopening", async (t) => {
  const port = await listen(t, http.createServer());
  const route = await register({
    name: "demo",
    root: process.cwd(),
    pid: process.pid,
    seconds: 30,
    reviewers: ["test@example.org"],
    port,
  });
  const pending = route.action("publish");
  route.stop();
  assert.equal((await pending).error, "CANCELLED");
  assert.equal(route.active(), false);
  route.restrict([]);
  assert.equal((await route.action("publish")).error, "NOT_AUTHORIZED");
});

test("managed requests negotiate identity for metered asset ranges", async (t) => {
  const host = "app.example.org";
  const app = await listen(
    t,
    http.createServer((req, res) => {
      if (req.headers["accept-encoding"] !== "identity") {
        res.writeHead(406);
        return res.end();
      }
      assert.equal(req.headers.range, "bytes=0-3");
      res.writeHead(206, {
        "content-type": "image/png",
        "content-length": "4",
        "content-range": "bytes 0-3/8",
        etag: '"pinned"',
      });
      res.end("data");
    }),
  );
  const route = await register({
    host,
    name: "asset",
    root: process.cwd(),
    pid: process.pid,
    port: app,
    seconds: 60,
    reviewers: ["device"],
  });
  await route.action("publish");
  t.after(() => route.stop());
  const port = await listen(
    t,
    gateway([route], null, async () => ({
      until: Date.now() + 5000,
      budget: 4,
    })),
  );
  for (const encoding of ["identity", "gzip, br"]) {
    const res = await new Promise((resolve, reject) =>
      http
        .get(
          {
            hostname: "127.0.0.1",
            port,
            headers: { host, range: "bytes=0-3", "accept-encoding": encoding },
          },
          resolve,
        )
        .on("error", reject),
    );
    assert.equal(res.statusCode, 206);
    assert.equal(res.headers.etag, '"pinned"');
    assert.equal(res.headers["content-range"], "bytes 0-3/8");
    let payload = "";
    for await (const chunk of res) payload += chunk;
    assert.equal(payload, "data");
  }
});

test("a connection from a previous publication cannot send bytes after ownership verification", async (t) => {
  let hits = 0,
    epoch = 1;
  const app = await listen(
    t,
    http.createServer((req, res) => {
      hits++;
      res.end("ok");
    }),
  );
  const host = "site.example.org";
  const route = {
    service: { host, port: app },
    epoch: () => epoch,
    active: () => true,
    connections: new Set(),
    async owned() {
      epoch++;
      return true;
    },
  };
  const port = await listen(
    t,
    gateway([route], null, async () => ({
      until: Date.now() + 5000,
      budget: 2,
    })),
  );
  const status = await new Promise((resolve, reject) =>
    http
      .get({ hostname: "127.0.0.1", port, headers: { host } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      })
      .on("error", reject),
  );
  assert.equal(status, 503);
  assert.equal(hits, 0);
});

test("only sockets connected before the same route observation may share it", async () => {
  const observe = connectedChecks();
  let epoch = 1,
    calls = 0;
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  const route = {
    epoch: () => epoch,
    active: () => true,
    owned: async () => {
      if (++calls === 1) {
        started.resolve();
        await release.promise;
        return true;
      }
      return false;
    },
  };
  const group = Array.from({ length: 6 }, () => observe(route, 1));
  await started.promise;
  const next = observe(route, 1);
  assert.equal(await next, false);
  assert.equal(calls, 2);
  release.resolve();
  assert.deepEqual(await Promise.all(group), Array(6).fill(true));
  assert.equal(await observe(route, 1), false);
  assert.equal(calls, 3);
  const stale = observe(route, 1);
  epoch++;
  const latest = observe(route, 2);
  const other = observe({ ...route, owned: async () => true }, 2);
  assert.deepEqual(await Promise.all([stale, latest, other]), [
    false,
    false,
    true,
  ]);
  assert.equal(calls, 4);
  const flaky = {
    ...route,
    owned() {
      throw Error("unavailable");
    },
  };
  assert.equal(await observe(flaky, 2), false);
  flaky.owned = async () => true;
  assert.equal(await observe(flaky, 2), true);
});

test("a missing accepted socket denies only its own connected peer", async () => {
  const check = connectedChecks();
  let calls = 0;
  const route = {
    active: () => true,
    epoch: () => 7,
    owned: async (ports) => {
      calls++;
      assert.deepEqual(ports, [51001, 51002]);
      return new Set([51001]);
    },
  };
  assert.deepEqual(
    await Promise.all([check(route, 7, 51001), check(route, 7, 51002)]),
    [true, false],
  );
  assert.equal(calls, 1);
});

test("a late ownership failure cannot stop a later publication", async (t) => {
  const port = await listen(t, http.createServer());
  const service = {
    name: "demo",
    root: process.cwd(),
    pid: process.pid,
    seconds: 30,
    reviewers: ["test@example.org"],
    port,
  };
  const route = await register(service);
  assert.equal((await route.action("publish")).state, "published");

  // identity() captures the unexpected owner before its first await.
  service.pid = 0;
  const previous = route.owned();
  service.pid = process.pid;
  route.stop();
  const stopped = route.epoch();
  const replacement = route.action("publish");
  assert.equal(await previous, false);
  const active = await replacement;
  assert.equal(active.state, "published");
  assert.equal(route.active(), true);
  assert.equal(route.epoch(), stopped + 1);

  service.pid = 0;
  assert.equal(await route.owned(), false);
  assert.equal(route.active(), false);
});

test("a busy Linux listener admits later peers only after a fresh group check", async () => {
  const check = connectedChecks({ serialize: true });
  const calls = [];
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  const route = {
    epoch: () => 7,
    active: () => true,
    async owned(ports) {
      calls.push([...ports]);
      if (calls.length === 1) {
        started.resolve();
        await release.promise;
        return true;
      }
      return new Set([53]);
    },
  };
  const one = check(route, 7, 51);
  await started.promise;
  const two = check(route, 7, 52);
  // Another route must proceed, even while the first observation is pending.
  const other = { ...route, owned: () => true };
  assert.equal(await check(other, 7, 1), true);
  const three = check(route, 7, 53);
  assert.deepEqual(calls, [[51]]);
  release.resolve();
  assert.deepEqual(await Promise.all([one, two, three]), [true, false, true]);
  assert.deepEqual(calls, [[51], [52, 53]]);
  assert.equal(await check(route, 7, 54), false);
  assert.deepEqual(calls.at(-1), [54]);
});

test("pending Linux groups cannot pin a new generation or survive a stop", async () => {
  const check = connectedChecks({ serialize: true });
  let epoch = 1,
    active = true;
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  const calls = [];
  const route = {
    epoch: () => epoch,
    active: () => active,
    async owned(ports) {
      calls.push(...ports);
      if (ports.includes(11)) {
        started.resolve();
        await release.promise;
        throw Error("old owner unavailable");
      }
      return true;
    },
  };
  const one = check(route, 1, 11);
  await started.promise;
  const queued = check(route, 1, 12);
  epoch++;
  assert.equal(await check(route, 2, 21), true);
  const stopped = check(route, 2, 22);
  active = false;
  release.resolve();
  assert.deepEqual(await Promise.all([one, queued, stopped]), [
    false,
    false,
    false,
  ]);
  assert.deepEqual(calls, [11, 21]);
});

test("a group cannot outgrow the route socket limit when peers disconnect", async () => {
  const check = connectedChecks({ serialize: true });
  const route = {
    epoch: () => 1,
    active: () => true,
    owned: async (ports) => ports.length === 32,
  };
  const results = await Promise.all(
    Array.from({ length: 33 }, (_, i) => check(route, 1, i + 100)),
  );
  assert.deepEqual(results, [...Array(32).fill(true), false]);
});

test("abandoned requests cannot crowd out the next connected sockets", async () => {
  const check = connectedChecks({ serialize: true });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const observed = [];
  const route = {
    epoch: () => 1,
    active: () => true,
    async owned(ports) {
      observed.push(ports);
      if (observed.length === 1) {
        started.resolve();
        await release.promise;
      }
      return new Set([ports[0]]);
    },
  };
  const first = check(route, 1, 100);
  await started.promise;
  const closed = Array.from({ length: 32 }, (_, i) => {
    const peer = new EventEmitter();
    const result = check(route, 1, 200 + i, peer);
    peer.emit("close");
    return result;
  });
  const fresh = new EventEmitter();
  const next = check(route, 1, 300, fresh);
  const missing = check(route, 1, 301);
  release.resolve();
  assert.deepEqual(await Promise.all([first, next, missing]), [
    true,
    true,
    false,
  ]);
  assert.deepEqual(await Promise.all(closed), Array(32).fill(false));
  assert.deepEqual(observed, [[100], [300, 301]]);
  assert.equal(fresh.listenerCount("close"), 0);
});

test("an empty observation skips the helper and never authorizes a later peer", async () => {
  const check = connectedChecks();
  const calls = [];
  const route = {
    epoch: () => 1,
    active: () => true,
    async owned(ports) {
      calls.push(ports);
      return true;
    },
  };
  assert.equal(await check(route, 1, 99, { destroyed: true }), false);
  const peer = new EventEmitter();
  const abandoned = check(route, 1, 100, peer);
  peer.emit("close");
  assert.equal(await abandoned, false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(calls, []);
  assert.equal(await check(route, 1, 101), true);
  assert.deepEqual(calls, [[101]]);
});

test("a late socket cannot replace a queued observation for the current publication", async () => {
  const check = connectedChecks({ serialize: true });
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  const observed = [];
  const route = {
    epoch: () => 2,
    active: () => true,
    async owned(ports) {
      observed.push([...ports]);
      if (ports.includes(21)) {
        started.resolve();
        await release.promise;
      }
      return true;
    },
  };
  const one = check(route, 2, 21);
  await started.promise;
  const two = check(route, 2, 22);
  const stale = check(route, 1, 11);
  const three = check(route, 2, 23);
  assert.equal(await stale, false);
  release.resolve();
  assert.deepEqual(await Promise.all([one, two, three]), [true, true, true]);
  assert.deepEqual(observed, [[21], [22, 23]]);
});

test("only an unavailable managed redemption maps to a temporary failure", async (t) => {
  const { RedeemUnavailable } = await import("./gateway.js");
  const host = "app.example.org";
  let connections = 0;
  const app = http.createServer();
  app.on("connection", (socket) => {
    connections++;
    socket.destroy();
  });
  const port = await listen(t, app);
  const route = {
    service: { host, port },
    active: () => true,
    epoch: () => 1,
    issuedAfter: () => 0,
    connections: new Set(),
  };
  for (const [managed, error, status] of [
    [true, new RedeemUnavailable(), 503],
    [false, new RedeemUnavailable(), 403],
    [true, Error("CONTROL_DENIED"), 403],
    [true, Error("MANAGED_429"), 403],
  ]) {
    let calls = 0;
    const fail = async () => {
      calls++;
      throw error;
    };
    const proxy = await listen(
      t,
      gateway([route], fail, managed ? fail : null),
    );
    const [res] = await once(
      http.get({ hostname: "127.0.0.1", port: proxy, headers: { host } }),
      "response",
    );
    assert.equal(res.statusCode, status);
    assert.equal(res.headers["cache-control"], "no-store");
    let bytes = 0;
    for await (const chunk of res) bytes += chunk.length;
    assert.equal(bytes, 0);
    assert.equal(calls, 1);
    assert.equal(connections, 0);
  }
});

test("self-hosted limits reject partial, fractional and unbounded settings", () => {
  const valid = (requestLimits, websocketPath) =>
    config.safeParse({
      team: "fixture",
      services: [
        {
          name: "app",
          root: "/fixture",
          aud: "a".repeat(64),
          pid: 1,
          port: 3000,
          seconds: 60,
          host: "app.example.test",
          reviewers: ["r@example.test"],
          requestLimits,
          websocketPath,
        },
      ],
    }).success;
  const max = { concurrency: 32, perMinute: 60000, burst: 1024 };
  assert(valid(undefined));
  assert(valid(max));
  const output = { ...max, outputBytes: 512 };
  assert(valid(output));
  assert(valid({ ...output, reviewerOutputBytes: 512 }));
  assert(!valid({ ...max, reviewerOutputBytes: 1 }));
  for (const n of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "7", null]) {
    assert(!valid({ ...max, outputBytes: n }));
    assert(!valid({ ...output, reviewerOutputBytes: n }));
  }
  assert(!valid({ ...output, reviewerOutputBytes: 513 }));
  for (const key of Object.keys(max)) {
    for (const value of [undefined, 0, 1.5, max[key] + 1, "2"]) {
      assert(!valid({ ...max, [key]: value }));
    }
  }
  assert(!valid({ ...max, queue: 1 }));
  assert(valid({ ...max, perReviewer: 32 }));
  const rate = { perMinute: 2, burst: 3 };
  assert(valid({ ...max, reviewerStarts: rate }));
  for (const reviewerStarts of [
    null,
    {},
    { perMinute: 2 },
    { burst: 3 },
    { ...rate, burst: 0 },
    { ...rate, perMinute: 0.1 },
    { ...rate, burst: 4 },
    { ...rate, perMinute: 3 },
    { ...rate, extra: 1 },
  ])
    assert(!valid({ ...max, ...rate, reviewerStarts }));
  for (const perReviewer of [0, 1.5, 3, "1", null])
    assert(!valid({ ...max, concurrency: 2, perReviewer }));
  assert(valid({ ...max, webSockets: 1 }, "/events"));
  const shared = { ...max, webSockets: 2, reviewerWebSockets: 1 };
  assert(valid(shared, "/events"));
  assert(!valid(shared));
  assert(!valid({ ...max, reviewerWebSockets: 1 }, "/events"));
  assert(
    !valid({ ...shared, perReviewer: 1, reviewerWebSockets: 2 }, "/events"),
  );
  for (const reviewerWebSockets of [0, 1.5, 3, "1", null])
    assert(!valid({ ...shared, reviewerWebSockets }, "/events"));
  assert(!valid({ ...max, webSockets: 1 }));
  for (const webSockets of [0, 1.5, 3, "1", null]) {
    assert(!valid({ ...max, concurrency: 2, webSockets }, "/events"));
  }
});

test("self-hosted refill is bounded, monotonic and separate for each service", () => {
  const service = { requestLimits: { concurrency: 1, burst: 2, perMinute: 2 } };
  const route = { service, connections: new Set() };
  const next = (ms) => selfHostedRetry(route, ms);
  assert.equal(next(0), 0);
  assert.equal(next(0), 0);
  assert.equal(next(0), 30);
  assert.equal(next(29001), 1);
  assert.equal(next(0), 1);
  assert.equal(next(30000), 0);
  assert.equal(next(30000), 30);
  assert.equal(selfHostedRetry({ ...route }, 30000), 0);
  assert.equal(next(900000), 0);
  assert.equal(next(900000), 0);
  assert.equal(next(900000), 30);
});

test("self-hosted HTTP and WebSocket admissions share starts and connection slots after authentication", async (t) => {
  const host = "app.example.test";
  const route = {
    service: {
      host,
      port: 3000,
      websocketPath: "/events",
      requestLimits: { concurrency: 1, perMinute: 1, burst: 2 },
    },
    active: () => true,
    epoch: () => 1,
    issuedAfter: () => 0,
    connections: new Set(),
    owned: async () => false,
  };
  const verify = async (token) => {
    if (token !== "valid") throw Error("denied");
    return Date.now() + 10000;
  };
  const server = gateway([route], verify);
  // Keep the handshake in flight. No listener, TCP or application bytes.
  const connected = Promise.withResolvers();
  const upstream = Object.assign(new EventEmitter(), { destroy() {} });
  const connect = t.mock.method(net, "connect", () => {
    connected.resolve();
    return upstream;
  });
  function peer() {
    return Object.assign(new EventEmitter(), {
      destroy() {
        this.destroyed = true;
        this.emit("close");
      },
      end(text, done) {
        this.reply = text;
        done();
      },
    });
  }
  const request = (socket, token) => ({
    method: "GET",
    url: "/events",
    socket,
    headersDistinct: { host: [host] },
    headers: {
      host,
      origin: "https://" + host,
      upgrade: "websocket",
      "cf-access-jwt-assertion": token,
    },
  });
  const open = (token) => {
    const socket = peer();
    const closed = once(socket, "close");
    server.emit("upgrade", request(socket, token), socket, Buffer.alloc(0));
    return { socket, closed };
  };
  function get(token, handler = server) {
    const socket = peer();
    const req = request(socket, token);
    delete req.headers.upgrade;
    return new Promise((resolve, reject) => {
      handler.emit("request", req, {
        writeHead(code, headers) {
          resolve([code, headers["retry-after"]]);
        },
        setHeader() {},
        end() {
          socket.destroy();
        },
        destroy() {
          socket.destroy();
          reject(Error("unexpected close"));
        },
      });
    });
  }
  const refused = open("invalid");
  await refused.closed;
  assert.equal(refused.socket.reply, undefined);
  assert.deepEqual(await get("invalid"), [403, undefined]);
  const first = open("valid");
  await connected.promise;
  assert.equal(route.connections.size, 1);
  assert.deepEqual(await get("valid"), [429, "1"]);
  upstream.emit("connect");
  await first.closed;
  assert.equal(route.connections.size, 0);
  assert.equal(connect.mock.callCount(), 1);
  // The failed upstream proof still consumed a start. Use an in-memory
  // response for the remaining HTTP start, then verify shared exhaustion.
  route.render = (_req, res) => {
    res.writeHead(200, {});
    res.end();
  };
  assert.deepEqual(await get("valid"), [200, undefined]);
  assert.deepEqual(await get("valid"), [429, "60"]);
  const limited = open("valid");
  await limited.closed;
  assert.match(limited.socket.reply, /^HTTP\/1\.1 429 Too Many Requests\r\n/);
  assert.match(limited.socket.reply, /\r\nRetry-After: 60\r\n/);
  assert.equal(connect.mock.callCount(), 1);
  const cloud = gateway([route], null, async () => ({
    until: Date.now() + 10000,
  }));
  assert.deepEqual(await get("valid", cloud), [200, undefined]);
  assert.equal(route.connections.size, 0);
});

test(
  "self-hosted WebSocket ceiling leaves capacity for HTTP across concurrent upgrades",
  { timeout: 15000 },
  async (t) => {
    const { WebSocket, WebSocketServer } = await import("ws");
    const app = http.createServer((_req, res) => res.end("response"));
    const port = await listen(t, app);
    const echo = new WebSocketServer({ server: app });
    t.after(() => {
      for (const client of echo.clients) client.terminate();
      echo.close();
    });
    let upgrades = 0;
    echo.on("connection", (ws) => {
      upgrades++;
      ws.on("message", (message) => ws.send(message));
    });
    const host = "live.example.test";
    const route = await register({
      name: "live",
      host,
      websocketPath: "/events",
      port,
      pid: process.pid,
      root: process.cwd(),
      seconds: 60,
      reviewers: ["test@example.org"],
      requestLimits: { concurrency: 2, webSockets: 1, perMinute: 1, burst: 3 },
    });
    await route.action("publish");
    t.after(() => route.stop());
    const proxy = gateway([route], async (token) => {
      assert.equal(token, "allowed");
      return Date.now() + 60000;
    });
    const local = await listen(t, proxy);
    const headers = { host, "cf-access-jwt-assertion": "allowed" };
    function open() {
      const ws = new WebSocket("ws://127.0.0.1:" + local + "/events", {
        headers,
        origin: "https://" + host,
      });
      t.after(() => ws.terminate());
      return new Promise((resolve, reject) => {
        ws.once("error", reject);
        ws.once("open", () => resolve(ws));
        ws.once("unexpected-response", (_req, res) => {
          res.resume();
          ws.terminate();
          resolve([res.statusCode, res.headers["retry-after"]]);
        });
      });
    }
    const pair = await Promise.all([open(), open()]);
    const first = pair.find((x) => x instanceof WebSocket);
    assert(first);
    assert.deepEqual(pair.find(Array.isArray), [429, "1"]);
    assert.equal(upgrades, 1);
    const get = () =>
      new Promise((resolve, reject) => {
        http
          .get({ host: "127.0.0.1", port: local, headers }, (res) => {
            res.resume();
            res.once("end", () => resolve(res.statusCode));
          })
          .once("error", reject);
      });
    assert.equal(await get(), 200);
    const closed = once(first, "close");
    first.close();
    await closed;
    for (let i = 0; i < 100 && route.connections.size; i++)
      await new Promise((r) => setTimeout(r, 10));
    assert.equal(route.connections.size, 0);
    const next = await open();
    assert(next instanceof WebSocket);
    assert.equal(upgrades, 2);
    const echoed = once(next, "message");
    next.send("still live");
    assert.equal(String((await echoed)[0]), "still live");
    // Only accepted starts consumed tokens, including the replacement socket.
    assert.equal(await get(), 429);
  },
);

test("a busy listener retries only live, unconfirmed peers", async () => {
  const check = connectedChecks();
  const gone = new EventEmitter();
  const calls = [];
  const route = {
    retryMissingPeers: true,
    epoch: () => 1,
    active: () => true,
    async owned(ports) {
      calls.push(ports);
      if (calls.length === 1) {
        gone.emit("close");
        return new Set([50101]);
      }
      return new Set([50103]);
    },
  };
  const first = check(route, 1, 50101);
  const cancelled = check(route, 1, 50102, gone);
  const later = check(route, 1, 50103);
  assert.equal(await first, true);
  assert.equal(calls.length, 1);
  assert.equal(await cancelled, false);
  assert.equal(await later, true);
  assert.deepEqual(calls, [[50101, 50102, 50103], [50103]]);
  assert.equal(gone.listenerCount("close"), 0);
});

test("a fresh proof cannot admit an old generation or a closed peer", async () => {
  for (const event of ["republish", "close", "inactive"]) {
    let epoch = 1,
      active = true,
      calls = 0;
    const peer = new EventEmitter();
    const route = {
      retryMissingPeers: true,
      epoch: () => epoch,
      active: () => active,
      async owned(ports) {
        if (++calls === 1) return new Set();
        if (event === "republish") epoch++;
        if (event === "close") peer.emit("close");
        if (event === "inactive") active = false;
        return new Set(ports);
      },
    };
    assert.equal(await connectedChecks()(route, epoch, 50101, peer), false);
    assert.equal(calls, 2);
    assert.equal(peer.listenerCount("close"), 0);
  }
});

test("failed ownership and exhausted accept waits never admit a peer", async () => {
  for (const result of [false, new Set()]) {
    let calls = 0;
    const route = {
      retryMissingPeers: true,
      epoch: () => 1,
      active: () => true,
      async owned() {
        calls++;
        return result;
      },
    };
    assert.equal(await connectedChecks()(route, 1, 50101), false);
    assert(calls >= 1 && calls <= 6);
    if (!result) assert.equal(calls, 1);
  }
});

test("self-hosted reviewer and service starts debit together only on admission", () => {
  const service = {
    reviewers: ["a", "b", "c"],
    requestLimits: {
      concurrency: 2,
      perMinute: 2,
      burst: 2,
      reviewerStarts: { perMinute: 1, burst: 1 },
    },
  };
  const route = { service, connections: new Set() };
  const get = (reviewer, ms) =>
    selfHostedRetry(route, ms, undefined, { peer: {}, reviewer });
  assert.equal(get("a", 0), 0);
  assert.equal(get("a", 0), 60);
  assert.equal(get("b", 0), 0);
  assert.equal(get("a", 0), 60);
  assert.equal(get("c", 0), 30);
  assert.equal(get("c", 30000), 0);
  assert.equal(get("c", 29999), 60);
  assert.equal(get("a", 60000), 0);
  assert.equal(get("b", 60000), 30);
  assert.equal(get("b", 90000), 0);
});

test("self-hosted reviewer slot refusals spend neither burst", () => {
  const service = {
    reviewers: ["a", "b"],
    requestLimits: {
      concurrency: 2,
      perReviewer: 1,
      perMinute: 2,
      burst: 2,
      reviewerStarts: { perMinute: 1, burst: 2 },
    },
  };
  const route = { service, connections: new Set() };
  const peer = {};
  const admit = (reviewer, peer) =>
    selfHostedRetry(route, 0, undefined, { peer, reviewer });
  assert.equal(admit("a", peer), 0);
  route.connections.add(peer);
  assert.equal(admit("a", {}), 1);
  route.connections.delete(peer);
  assert.equal(admit("a", {}), 0);
  assert.equal(admit("b", {}), 30);
});

test(
  "two self-hosted reviewers share one IP and one burst but hold separate connection slots",
  { timeout: 15000 },
  (t) => reviewerTraffic(t, false),
);
test(
  "self-hosted reviewer limits persist after socket close and leave starts for another email",
  { timeout: 15000 },
  (t) => reviewerTraffic(t, true),
);
async function reviewerTraffic(t, limitStarts) {
  const { WebSocket, WebSocketServer } = await import("ws");
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const reviewers = ["first@example.test", "second@example.test"];
  const host = "demo.example.test",
    aud = "c".repeat(64);
  const app = http.createServer((_req, res) => res.end("ok"));
  const port = await listen(t, app);
  const sockets = new WebSocketServer({ server: app });
  t.after(() => {
    for (const ws of sockets.clients) ws.terminate();
    sockets.close();
  });
  const route = await register({
    name: "demo",
    host,
    aud,
    root: process.cwd(),
    pid: process.pid,
    port,
    seconds: 90,
    websocketPath: "/events",
    reviewers,
    requestLimits: {
      concurrency: 2,
      ...(limitStarts
        ? { reviewerStarts: { perMinute: 1, burst: 1 } }
        : { perReviewer: 1 }),
      perMinute: 1,
      burst: 3,
    },
  });
  await route.action("publish");
  t.after(() => route.stop());
  const local = await listen(t, gateway([route], access("demo", publicKey)));
  async function headers(email, sub) {
    const jwt = await new SignJWT({ email })
      .setProtectedHeader({ alg: "RS256" })
      .setAudience(aud)
      .setIssuer("https://demo.cloudflareaccess.com")
      .setIssuedAt()
      .setExpirationTime("1h")
      .setSubject(sub)
      .sign(privateKey);
    return { host, "cf-access-jwt-assertion": jwt };
  }
  async function get(email) {
    const h = await headers(email, "browser");
    return new Promise((resolve, reject) =>
      http
        .get({ hostname: "127.0.0.1", port: local, headers: h }, (res) => {
          res.resume();
          res.once("end", () =>
            resolve([res.statusCode, res.headers["retry-after"]]),
          );
        })
        .once("error", reject),
    );
  }
  const socket = new WebSocket("ws://127.0.0.1:" + local + "/events", {
    origin: "https://" + host,
    headers: await headers(reviewers[0], "socket"),
  });
  t.after(() => socket.terminate());
  await once(socket, "open");
  assert.deepEqual(await get("unlisted@example.test"), [403, undefined]);
  const denied = await get(reviewers[0]);
  if (limitStarts) {
    assert.equal(denied[0], 429);
    assert(Number(denied[1]) >= 45);
  } else assert.deepEqual(denied, [429, "1"]);
  assert.deepEqual(await get(reviewers[1]), [200, undefined]);
  const closed = once(socket, "close");
  socket.close();
  await closed;
  for (let i = 0; i < 100 && route.connections.size; i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.equal(route.connections.size, 0);
  if (limitStarts) {
    assert.equal((await get(reviewers[0]))[0], 429);
  } else {
    assert.deepEqual(await get(reviewers[0]), [200, undefined]);
  }
  assert.equal((await get(reviewers[1]))[0], 429);
}

test("a second tab cannot occupy the other reviewer's update slot or spend its start", () => {
  const service = {
    reviewers: ["a", "b", "c"],
    requestLimits: {
      concurrency: 4,
      webSockets: 2,
      reviewerWebSockets: 1,
      perMinute: 1,
      burst: 4,
    },
  };
  const route = { service, connections: new Set() };
  function admit(reviewer, socket = true) {
    const peer = {};
    const delay = selfHostedRetry(route, 0, socket ? peer : undefined, {
      peer,
      reviewer,
    });
    if (!delay) route.connections.add(peer);
    return delay;
  }
  assert.equal(selfHostedRetry(route, 0, {}, { peer: {}, reviewer: "a" }), 1);
  assert.equal(admit(undefined), 1);
  assert.equal(admit("a", false), 0);
  assert.equal(admit("a"), 0);
  assert.equal(admit("a"), 1);
  assert.equal(admit("b"), 0);
  assert.equal(admit("c"), 1);
  const [, firstSocket] = route.connections;
  route.connections.delete(firstSocket);
  assert.equal(admit("a"), 0);
  assert.equal(admit("c", false), 60);
});

test(
  "HTTP and app updates share a hard output limit across concurrent tabs",
  { timeout: 15000 },
  async (t) => {
    const { WebSocket, WebSocketServer } = await import("ws");
    const host = "demo.example.test",
      reviewers = ["a@example.test", "b@example.test", "c@example.test"];
    let hits = 0;
    const app = http.createServer((req, res) => {
      hits++;
      res.end(req.url === "/big" ? "123456" : "1234");
    });
    const port = await listen(t, app);
    const sockets = new WebSocketServer({ server: app });
    t.after(() => {
      for (const ws of sockets.clients) ws.terminate();
      sockets.close();
    });
    sockets.on("connection", (s) => {
      s.on("error", () => {});
      s.on("message", (m) => s.send(m));
    });
    const route = await register({
      name: "demo",
      port,
      host,
      pid: process.pid,
      root: process.cwd(),
      seconds: 60,
      reviewers,
      websocketPath: "/events",
      requestLimits: {
        concurrency: 8,
        burst: 32,
        perMinute: 60,
        outputBytes: 9,
        reviewerOutputBytes: 5,
      },
    });
    await route.action("publish");
    t.after(() => route.stop());
    const local = await listen(
      t,
      gateway([route], async (reviewer) => ({
        reviewer,
        until: Date.now() + 15000,
      })),
    );
    const headers = (i) => ({
      host,
      "cf-access-jwt-assertion": reviewers[i] ?? "other",
    });
    function read(i, path = "/", method = "GET") {
      return new Promise((resolve, reject) => {
        const r = http.request(
          {
            hostname: "127.0.0.1",
            port: local,
            headers: headers(i),
            method,
            path,
          },
          (res) => {
            let body = "";
            res.on("data", (v) => (body += v));
            res.once("aborted", () => resolve(["aborted", body]));
            res.once("end", () =>
              resolve([res.statusCode, body, res.headers["x-preview-error"]]),
            );
          },
        );
        r.on("error", reject);
        r.end();
      });
    }
    assert.deepEqual(await read(3), [403, "", undefined]);
    assert.equal(hits, 0);
    const full = [403, "", "output_limit"];
    assert.deepEqual(await read(0, "/big"), full);
    assert.deepEqual(await read(0, "/big", "HEAD"), [200, "", undefined]);
    const ws = new WebSocket("ws://127.0.0.1:" + local + "/events", {
      origin: "https://" + host,
      headers: headers(0),
    });
    t.after(() => ws.terminate());
    await once(ws, "open");
    const message = once(ws, "message");
    ws.send("a");
    assert.equal((await message)[0].toString(), "a");
    const both = await Promise.all([read(0), read(0)]);
    assert.deepEqual(
      both.sort((a, b) => a[0] - b[0]),
      [[200, "1234", undefined], full],
    );
    const before = hits;
    assert.deepEqual(await read(0), full);
    assert.equal(hits, before);
    const close = once(ws, "close");
    ws.on("message", () => assert.fail("sent after allowance exhausted"));
    ws.send("b");
    await close;
    assert.deepEqual(await read(1), [200, "1234", undefined]);
    assert.deepEqual(await read(2), full);
    await route.action("stop");
    await route.action("publish");
    assert.deepEqual(await read(2), full);
  },
);

test("a streamed body cannot spend the next reviewer's bytes", async (t) => {
  const host = "stream.example.test";
  const port = await listen(
    t,
    http.createServer((req, res) => {
      res.write("a");
      setTimeout(() => res.end("bb"), 100);
    }),
  );
  const route = await register({
    name: "stream",
    port,
    host,
    pid: process.pid,
    root: process.cwd(),
    seconds: 60,
    reviewers: ["a@example.test", "b@example.test"],
    requestLimits: {
      concurrency: 3,
      burst: 8,
      perMinute: 8,
      outputBytes: 4,
      reviewerOutputBytes: 2,
    },
  });
  await route.action("publish");
  t.after(() => route.stop());
  const local = await listen(
    t,
    gateway([route], async (reviewer) => ({
      reviewer,
      until: Date.now() + 15000,
    })),
  );
  for (const reviewer of route.service.reviewers) {
    const res = await new Promise((resolve, reject) =>
      http
        .get(
          {
            hostname: "127.0.0.1",
            port: local,
            headers: { host, "cf-access-jwt-assertion": reviewer },
          },
          resolve,
        )
        .on("error", reject),
    );
    let body = "";
    res.on("data", (v) => (body += v));
    await once(res, "close").catch((e) => assert.equal(e.code, "ECONNRESET"));
    assert.equal(res.complete, false);
    assert.equal(body, "a");
  }
});
