import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, hash } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { generateKeyPair, SignJWT } from "jose";
import { appRequest, appResponse } from "./app-cookies.js";
import { authorizeDevice } from "./device.js";
import { gateway } from "./gateway.js";
import { register } from "./registry.js";

const incoming = "x-preview-app-cookie",
  outgoing = "x-preview-app-set-cookie";
const names = ["__Host-user", "sid"];
const pair = "__Host-user=test==; sid=sample";
const strict = "; Path=/; Secure; HttpOnly; SameSite=Strict";

test("only canonical approved names and values on ordinary HTTP requests", () => {
  const req = (value = pair, headers = {}, method = "GET") => ({
    method,
    headers: { [incoming]: value, ...headers },
    headersDistinct: { [incoming]: [value] },
  });
  assert.deepEqual(appRequest(req(), names), { names, value: pair });
  const full = "sid=" + "x".repeat(4092);
  assert.equal(appRequest(req(full), names).value.length, 4096);
  for (const bad of [
    undefined,
    null,
    [],
    ["sid", "Sid"],
    "sid",
    ["sid", null],
    Array.from({ length: 9 }, (_, i) => "sid" + i),
  ]) {
    assert.throws(() => appRequest(req("sid=x"), bad));
  }
  for (const name of [
    "cf_authorization",
    "CF_Session",
    "cF_Binding",
    "cf_clearance",
    "__cf_bm",
    "_cfuvid",
    "access",
    "Preview_token",
    "pf.id",
    "PeekFinch",
    "control",
    "__Host-Cf_Authorization",
    "__Secure-Access",
    "__host-sid",
    "__Host-Http-cf",
    " sid",
    "sid ",
    "sid\t",
    "sid\n",
    "a".repeat(65),
  ]) {
    assert.throws(() => appRequest(req("sid=x"), ["sid", name]));
  }
  for (const value of [
    full + "x",
    "sid=x; sid=y",
    "sid=x; Sid=y",
    "sid=x; unrelated=y",
    "sid=x, sid=y",
    "sid=a b",
    'sid="value"',
    "sid=x\\",
    "sid=x\t",
    "sid=x\r\n",
    "sid=xé",
    "sid",
    "sid =x",
    "SID=value",
  ]) {
    assert.throws(() => appRequest(req(value), names));
  }
  for (const method of ["WEBSOCKET", "HEAD", "PUT", "PATCH", "DELETE"])
    assert.throws(() => appRequest(req(pair, {}, method), names));
  for (const headers of [
    { upgrade: "websocket" },
    { range: "bytes=0-1" },
    { "if-none-match": "test" },
    { "last-event-id": "1" },
    { accept: "text/html, Text/Event-Stream; charset=utf-8" },
  ])
    assert.throws(() => appRequest(req(pair, headers), names));
});

test("response cookies cannot widen scope or smuggle extra fields", () => {
  const encode = (lines, headers = {}, statusCode = 200, path = "/login") =>
    appResponse(
      { statusCode, headers: { "set-cookie": lines, ...headers } },
      names,
      path,
    );
  assert.equal(encode(["sid=x; HttpOnly"]), JSON.stringify(["sid=x" + strict]));
  assert.equal(
    encode(["sid=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT"]),
    JSON.stringify(["sid=" + strict + "; Max-Age=0"]),
  );
  assert.equal(
    encode(["CF_Authorization=secret", "unrelated=secret"]),
    undefined,
  );
  assert.equal(
    encode(["sid=x"], { "content-type": "text/event-stream" }),
    undefined,
  );
  for (const code of [206, 302, 401, 500])
    assert.equal(encode(["sid=x"], {}, code), undefined);
  assert.throws(() => encode(["sid=x"], {}, 200, "/private/login"));
  for (const cookies of [
    ["__Host-user=x; Secure"],
    ["sid=x; Domain=pages.dev"],
    ["sid=x; Path=/private"],
    ["sid=x; Path=/; path=/"],
    ["sid=x; SameSite=None"],
    ["sid=x; Partitioned"],
    ["sid=x; Max-Age=86400"],
    ["sid=x; Expires=bad"],
    ["sid=x; Secure=false"],
    ["sid=x, sid=y"],
    ["sid=x", "sid=y"],
    ["sid=x\r\n"],
    ["sid=" + "x".repeat(4090)],
  ])
    assert.throws(() => encode(cookies));
});

test("the paired gateway requires live redemption and accounts for both private cookie fields", async (t) => {
  const cfg = {
    management: "control.example.org",
    entryDomain: "entry.example.net",
    previewDomain: "pages.dev",
    device: randomUUID(),
  };
  const id = randomUUID(),
    host = id + ".pages.dev";
  const publication = { id, host };
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  async function listen(server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    return server.address().port;
  }
  const sent = [];
  const app = await listen(
    http.createServer((req, res) => {
      sent.push(req.headers);
      req.resume();
      res.setHeader("Set-Cookie", [
        "__Host-user=abc; Secure; Path=/; SameSite=Lax",
        "sid=; Max-Age=0; HttpOnly; Path=/",
        "CF_Authorization=private",
        "elsewhere=secret",
      ]);
      res.setHeader(outgoing, "untrusted");
      res.end("ok");
    }),
  );
  const route = await register({
    host,
    name: "local",
    port: app,
    pid: process.pid,
    root: process.cwd(),
    seconds: 90,
    reviewers: ["device"],
  });
  t.after(() => route.stop());
  await route.action("publish");
  const redeemed = new Map();
  const redeem = async (action, d) => {
    assert.equal(action, "redeem");
    const grant = redeemed.get(d.token);
    if (!grant) throw Error("denied");
    redeemed.delete(d.token);
    return grant;
  };
  const port = await listen(
    gateway([route], null, (token, req) =>
      authorizeDevice(cfg, publication, publicKey, redeem, token, req),
    ),
  );
  const dispatch = { revision: randomUUID(), service: randomUUID() };
  async function request({
    value = pair,
    bytes = 4096,
    claims = {},
    revoke = false,
  } = {}) {
    const target = "/account";
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      host,
      method: "POST",
      targetHash: hash("sha256", target, "hex"),
      bytes,
      generation: 1,
      dispatch,
      appCookies: names,
      ...claims,
    })
      .setProtectedHeader({ alg: "ES256", typ: "JWT" })
      .setSubject(id)
      .setIssuer("https://" + cfg.management)
      .setAudience(cfg.device)
      .setJti(randomUUID())
      .setIssuedAt(now)
      .setExpirationTime(now + 15)
      .sign(privateKey);
    if (!revoke) redeemed.set(token, { id, expires: now + 15, bytes });
    return new Promise((resolve, reject) => {
      const r = http.request(
        {
          host: "127.0.0.1",
          port,
          path: target,
          method: "POST",
          headers: {
            host,
            origin: "https://" + host,
            "x-preview-grant": token,
            cookie: "CF_Authorization=private; sid=ambient",
            authorization: "secret",
            "cf-access-jwt-assertion": "private",
            "content-length": "1",
            ...(value === null ? {} : { [incoming]: value }),
          },
        },
        (res) => {
          res.resume();
          res.once("end", () =>
            resolve({ status: res.statusCode, headers: res.headers }),
          );
        },
      );
      r.once("error", reject);
      r.end("x");
    });
  }
  for (const bad of [
    { revoke: true },
    { value: ["sid=one", "sid=two"] },
    { bytes: pair.length },
    { claims: { appCookies: undefined } },
    { claims: { dispatch: undefined } },
    { claims: { dispatch: { ...dispatch, service: "invalid" } } },
    { claims: { appCookies: ["CF_Authorization"] } },
  ]) {
    assert.equal((await request(bad)).status, 403);
  }
  cfg.previewDomain = "example.net";
  assert.equal((await request()).status, 403);
  cfg.previewDomain = "pages.dev";
  assert.equal(sent.length, 0);
  const expected = JSON.stringify([
    "__Host-user=abc" + strict,
    "sid=" + strict + "; Max-Age=0",
  ]);
  const bytes = pair.length + 1 + expected.length + 2;
  const good = await request({ bytes });
  assert.equal(good.status, 200);
  assert.equal(good.headers[outgoing], expected);
  assert.equal(good.headers["set-cookie"], undefined);
  assert.equal(sent[0].cookie, pair);
  for (const name of [
    incoming,
    "authorization",
    "cf-access-jwt-assertion",
    "x-preview-grant",
  ])
    assert.equal(sent[0][name], undefined);
  const login = await request({ value: null });
  assert.equal(login.status, 200);
  assert.equal(login.headers[outgoing], expected);
  assert.equal(sent.at(-1).cookie, undefined);
  const short = await request({ bytes: bytes - 1 });
  assert.equal(short.status, 502);
  assert.equal(short.headers[outgoing], undefined);
  const legacy = await request({
    value: null,
    claims: { appCookies: undefined },
  });
  assert.equal(legacy.status, 200);
  assert.equal(legacy.headers[outgoing], undefined);
  assert.equal(sent.at(-1).cookie, undefined);
});
