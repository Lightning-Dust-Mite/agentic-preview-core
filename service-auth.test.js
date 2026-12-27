import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { deviceApi, renewalDelay } from "./device.js";
import { validate } from "./provider/pair.js";
const management = "beta.example.com";
const device = randomUUID();
const serviceAuth = {
  management,
  device,
  clientId: randomBytes(16).toString("hex") + ".access",
  clientSecret: randomBytes(32).toString("hex"),
};
const cfg = {
  management,
  device,
  previewDomain: "pages.dev",
  entryDomain: "test.example.net",
  token: randomBytes(32).toString("base64url"),
  publicKey: "test",
  generation: "process",
  tunnel: { binary: "/usr/bin/cloudflared", sha256: "a".repeat(64) },
  service: {
    name: "app",
    branch: "main",
    pid: 42,
    root: "/test",
    port: 8080,
    seconds: 30,
  },
};
test("Service Auth stays pinned to a single paired Pages device and cannot enter through pairing", () => {
  for (const changes of [
    { management: "elsewhere.example.com" },
    { device: randomUUID() },
    { tunnel: undefined },
    { generation: undefined },
    { previewDomain: "test.example.net", entryDomain: undefined },
    { entryDomain: "share.example.com" },
    { serviceAuth: { ...serviceAuth, clientSecret: "invalid" } },
    { serviceAuth: { ...serviceAuth, clientId: "invalid" } },
    { serviceAuth: { ...serviceAuth, rogue: true } },
  ])
    assert.throws(() => deviceApi({ ...cfg, serviceAuth, ...changes }));
  const { publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const pairing = {
    management,
    device,
    previewDomain: cfg.previewDomain,
    entryDomain: cfg.entryDomain,
    token: cfg.token,
    publicKey,
  };
  assert.deepEqual(validate(JSON.stringify(pairing), management), pairing);
  assert.throws(() =>
    validate(JSON.stringify({ ...pairing, serviceAuth }), management),
  );
});
test("Only the fixed device calls can send the bound Service Auth pair alongside the bearer", async (t) => {
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    sent.push({ url, ...init });
    return Response.json({ ok: true });
  });
  const signal = new AbortController().signal;
  await deviceApi(cfg, signal)("publish", {});
  assert.deepEqual(sent.pop().headers, {
    "content-type": "application/json",
    authorization: "Bearer " + cfg.token,
  });
  const api = deviceApi({ ...cfg, serviceAuth }, signal);
  for (const action of [
    "rotate",
    "../owner/pair",
    "publish?",
    "https://example.org",
    "tunnel/",
  ])
    await assert.rejects(api(action, {}), /CONTROL_DENIED/);
  assert.equal(sent.length, 0);
  for (const action of [
    "publish",
    "heartbeat",
    "redeem",
    "stop",
    "detached",
    "tunnel",
  ]) {
    assert.deepEqual(await api(action, { test: 1 }), { ok: true });
    const req = sent.pop();
    assert.equal(req.url, "https://" + management + "/api/device/" + action);
    assert.equal(req.method, "POST");
    assert.equal(req.redirect, "error");
    assert.equal(req.body, '{"test":1}');
    assert.deepEqual(req.headers, {
      "content-type": "application/json",
      authorization: "Bearer " + cfg.token,
      "cf-access-client-id": serviceAuth.clientId,
      "cf-access-client-secret": serviceAuth.clientSecret,
    });
  }
});

test("only the bound Service Auth device may send the publication hash", async (t) => {
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    sent.push([
      url,
      JSON.parse(init.body),
      init.headers["cf-access-client-id"],
    ]);
    return Response.json({ stopped: true });
  });
  const signal = AbortSignal.timeout(1000);
  const leaseHash = randomBytes(32).toString("hex");
  const api = deviceApi({ ...cfg, serviceAuth }, signal);
  await assert.rejects(
    deviceApi(cfg, signal)("recover", { leaseHash }),
    /CONTROL_DENIED/,
  );
  for (const body of [
    {},
    { leaseHash: "x".repeat(64) },
    { leaseHash, device },
    { leaseHash, lease: randomUUID() },
  ])
    await assert.rejects(api("recover", body), /CONTROL_DENIED/);
  assert.deepEqual(sent, []);
  await api("recover", { leaseHash });
  assert.deepEqual(sent, [
    [
      `https://${management}/api/device/recover`,
      { leaseHash },
      serviceAuth.clientId,
    ],
  ]);
});

test("managed redemption distinguishes unavailable control from denied access without replay", async (t) => {
  const { RedeemUnavailable } = await import("./gateway.js");
  const api = deviceApi({ ...cfg, serviceAuth }, new AbortController().signal);
  let next,
    calls = 0;
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    calls++;
    if (next === "timeout") throw new DOMException("unrelated", "TimeoutError");
    if (next === "body")
      return {
        ok: true,
        status: 200,
        json: async () => {
          throw signal.reason;
        },
      };
    return new Response(null, {
      status: next,
      headers: { "retry-after": "1" },
    });
  });
  next = 503;
  await assert.rejects(
    api("redeem", {}),
    (e) => e instanceof RedeemUnavailable,
  );
  await assert.rejects(api("heartbeat", {}), /CONTROL_DENIED/);
  next = 403;
  await assert.rejects(api("redeem", {}), /CONTROL_DENIED/);
  next = 429;
  await assert.rejects(api("redeem", {}), /MANAGED_429/);
  next = "timeout";
  await assert.rejects(api("redeem", {}), /unrelated/);
  next = "body";
  t.mock.method(AbortSignal, "timeout", (ms) => {
    assert.equal(ms, 3500);
    return AbortSignal.abort(new DOMException("expired", "TimeoutError"));
  });
  await assert.rejects(
    api("redeem", {}),
    (e) => e instanceof RedeemUnavailable,
  );
  assert.equal(calls, 6);
});

for (const status of [403, 429]) {
  test(`device API cancels an unread ${status} body without delaying the error`, async (t) => {
    const api = deviceApi(cfg, new AbortController().signal);
    const retry = new Date(Date.now() + 60000).toUTCString();
    let cancellations = 0;
    const cleanup = Promise.withResolvers();
    const body = new ReadableStream({
      cancel() {
        cancellations++;
        return cleanup.promise;
      },
    });
    const fetch = t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(body, { status, headers: { "retry-after": retry } }),
    );
    const outcome = api("heartbeat", {}).catch((error) => error);
    try {
      const error = await Promise.race([
        outcome,
        new Promise((resolve) => setImmediate(resolve, null)),
      ]);
      assert.equal(cancellations, 1);
      assert.equal(fetch.mock.callCount(), 1);
      assert.ok(error, "control error must not wait for stream cleanup");
      assert.equal(
        error.message,
        status === 429 ? "MANAGED_429" : "CONTROL_DENIED",
      );
      if (status === 429)
        assert.equal(error.retryAt, new Date(retry).toISOString());
    } finally {
      cleanup.resolve();
    }
  });
}

test("managed leases spread only the first renewal and preserve the normal period", () => {
  const slots = Array(9).fill(0);
  for (let draw = 1000; draw < 10000; draw++) {
    const delay = renewalDelay(true, (min, max) => {
      assert.deepEqual([min, max], [1000, 10000]);
      return draw;
    });
    slots[Math.floor(delay / 1000) - 1]++;
  }
  assert.deepEqual(slots, Array(9).fill(1000));
  assert.equal(
    renewalDelay(false, () => assert.fail("unexpected new phase")),
    10000,
  );
});
test("the device client can call abandon and sends it to the fixed device path", async (t) => {
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    sent.push({ url, body: init.body });
    return Response.json({ abandoned: true });
  });
  const target = {
    id: "a".repeat(8) + "-0000-4000-8000-" + "b".repeat(12),
    generation: "c".repeat(8) + "-0000-4000-8000-" + "d".repeat(12),
  };
  const reply = await deviceApi(cfg, new AbortController().signal)(
    "abandon",
    target,
  );
  assert.deepEqual(reply, { abandoned: true });
  assert.equal(sent.length, 1);
  assert.equal(
    sent[0].url,
    "https://" + cfg.management + "/api/device/abandon",
  );
  assert.deepEqual(JSON.parse(sent[0].body), target);
});
