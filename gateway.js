import { setTimeout as delay } from "node:timers/promises";
import { appResponse } from "./app-cookies.js";
import { upgrade } from "./websocket.js";
import {
  needsReviewer,
  outputMeter,
  selfHostedRetry,
  verifyViewer,
} from "./registry.js";
import http from "node:http";
import net from "node:net";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { once } from "node:events";
export const browserPolicy = Object.freeze({
  contentSecurityPolicy:
    "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'none'; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; worker-src 'none'; base-uri 'self'; form-action 'self'",
  inlineScripts: false,
  dataImages: false,
  nextAction:
    "If the browser reports a policy violation, move inline JavaScript and data URL images to same-origin files and reload the preview.",
});
export function access(team, keys) {
  const issuer = "https://" + team + ".cloudflareaccess.com";
  keys ??= createRemoteJWKSet(new URL(issuer + "/cdn-cgi/access/certs"));
  return async (token, service, issuedAfter = 0) => {
    const { payload } = await jwtVerify(token, keys, {
      issuer,
      audience: service.aud,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "iat", "sub", "email"],
    });
    if (
      !Number.isInteger(payload.iat) ||
      payload.iat < issuedAfter ||
      payload.iat > Date.now() / 1000 + 5 ||
      !service.reviewers.includes(payload.email)
    )
      throw Error("DENIED");
    const until = payload.exp * 1000;
    return needsReviewer(service) ? { until, reviewer: payload.email } : until;
  };
}
const allow = [
  "accept",
  "accept-language",
  "content-type",
  "content-length",
  "range",
  "if-none-match",
  "last-event-id",
];
const responses = [
  "content-type",
  "content-length",
  "content-range",
  "etag",
  "last-modified",
  "accept-ranges",
  "content-encoding",
];
const pick = (headers, keys) =>
  Object.fromEntries(
    keys.filter((k) => headers[k] != null).map((k) => [k, headers[k]]),
  );
const acceptWaits = [10, 20, 40, 80, 80];
// Only sockets already connected before a check begins can share that
// observation. Never reuse an in-flight or completed ownership decision.
export function connectedChecks({ serialize = false } = {}) {
  const pending = new WeakMap();
  function join(batch, port, peer) {
    if (batch.peers.size >= 32) return Promise.resolve(false);
    // A reload can abandon an entire group behind a slow listener check.
    // Remove both the port and its waiter, even if the check is still busy.
    return new Promise((resolve) => {
      const cancel = () => finish(false);
      function finish(valid) {
        peer?.off("close", cancel);
        batch.peers.delete(finish);
        resolve(valid === true || (valid instanceof Set && valid.has(port)));
      }
      batch.peers.set(finish, port);
      peer?.once("close", cancel);
    });
  }
  return (route, epoch, localPort, peer) => {
    if (epoch !== route.epoch() || peer?.destroyed)
      return Promise.resolve(false);
    const waiting = pending.get(route);
    const same = waiting && waiting.epoch === epoch;
    if (same && !waiting.running) return join(waiting, localPort, peer);
    const batch = { epoch, peers: new Map() };
    pending.set(route, batch);
    // A Linux listener check starts external helpers. While one runs,
    // gather newly connected sockets for the NEXT check. Only wait for
    // completion. No peer can inherit the previous ownership result.
    const ready =
      serialize && same ? Promise.all([delay(5), waiting.result]) : delay(5);
    batch.result = ready
      .then(async () => {
        batch.running = true;
        if (pending.get(route) !== batch || !batch.peers.size) return false;
        // The handshake can precede accept(). Resolve confirmed peers now.
        // Later observations take only current waiters and inherit no proofs.
        const deadline = performance.now() + 250;
        for (let attempt = 0; batch.peers.size; attempt++) {
          if (epoch !== route.epoch() || !route.active()) return false;
          const valid = await route.owned([...batch.peers.values()]);
          if (epoch !== route.epoch() || !route.active()) return false;
          if (!route.retryMissingPeers || !(valid instanceof Set)) return valid;
          for (const [finish, port] of batch.peers)
            if (valid.has(port)) finish(valid);
          const wait = acceptWaits[attempt];
          if (
            !batch.peers.size ||
            wait === undefined ||
            performance.now() + wait > deadline
          )
            return false;
          await delay(wait);
          if (performance.now() >= deadline) return false;
        }
        return false;
      })
      .catch(() => false)
      .then((valid) => {
        for (const finish of batch.peers.keys()) finish(valid);
      })
      .finally(() => {
        if (pending.get(route) === batch) pending.delete(route);
      });
    return join(batch, localPort, peer);
  };
}
// Only the paired device can classify an unavailable redemption service.
// Never forward upstream error bodies or retry the request.
export class RedeemUnavailable extends Error {}

export function gateway(routes, verify, managed) {
  const checkConnected = connectedChecks({
    serialize: process.platform === "linux",
  });
  async function serve(req, res) {
    const reject = (code, retry) => {
      if (res.headersSent) return res.destroy();
      res.writeHead(code, {
        "cache-control": "no-store",
        connection: "close",
        ...(retry ? { "retry-after": String(retry) } : {}),
      });
      res.end();
    };
    const h = req.headers;
    const route = routes.find((r) => r.service.host === h.host);
    if (!route || !route.active() || req.headersDistinct.host?.length !== 1)
      return reject(404);
    const { service: s } = route;
    if (
      !["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(req.method) ||
      !/^\/(?!\/)/.test(req.url) ||
      /[\\#]/.test(req.url) ||
      /%(?:2f|5c|00|0d|0a|25)/i.test(req.url) ||
      /(?:^|\/)(?:\.|%2e){1,2}(?:\/|\?|$)/i.test(req.url)
    )
      return reject(400);
    if (
      (h.origin || !["GET", "HEAD"].includes(req.method)) &&
      h.origin !== "https://" + s.host
    )
      return reject(403);
    if (h["transfer-encoding"] || Number(h["content-length"] || 0) > 2 ** 20)
      return reject(413);
    if (route.connections.size >= 32)
      return reject(429, !managed && s.requestLimits ? 1 : undefined);
    const epoch = route.epoch();
    let until,
      reviewer,
      current,
      app,
      budget = Infinity;
    try {
      if (managed)
        ({ until, budget, app, current } = await managed(
          h["x-preview-grant"],
          req,
        ));
      else
        ({ until, reviewer } = await verifyViewer(
          verify,
          h["cf-access-jwt-assertion"],
          route,
        ));
    } catch (error) {
      return reject(managed && error instanceof RedeemUnavailable ? 503 : 403);
    }
    if (route.connections.size >= 32)
      return reject(429, !managed && s.requestLimits ? 1 : undefined);
    if (epoch !== route.epoch() || !route.active() || !(until > Date.now()))
      return reject(403);
    const peer = req.socket;
    if (peer.destroyed) return;
    const output = managed ? undefined : outputMeter(route, reviewer);
    const exhausted = () => {
      res.setHeader("x-preview-error", "output_limit");
      return reject(403);
    };
    if (output && !output.fits(1)) return exhausted();
    const retry =
      !managed &&
      selfHostedRetry(route, performance.now(), undefined, { peer, reviewer });
    if (retry) return reject(429, retry);
    route.connections.add(peer);
    let upstream;
    const timer = setTimeout(
      () => peer.destroy(),
      Math.min(until - Date.now(), 60000),
    );
    peer.once("close", () => {
      clearTimeout(timer);
      route.connections.delete(peer);
      upstream?.destroy();
    });
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader(
      "content-security-policy",
      browserPolicy.contentSecurityPolicy,
    );
    res.setHeader("connection", "close");
    if (route.render) return route.render(req, res, output);
    // Check ownership after the socket connects, before sending application bytes.
    upstream = net.connect({ host: "127.0.0.1", port: s.port });
    upstream.on("error", () => reject(503));
    try {
      await once(upstream, "connect");
    } catch {
      return;
    }
    if (
      !(await checkConnected(route, epoch, upstream.localPort, peer)) ||
      epoch !== route.epoch() ||
      upstream.destroyed ||
      !route.active() ||
      peer.destroyed ||
      (current && !current()) ||
      until <= Date.now()
    ) {
      upstream.destroy();
      return reject(503);
    }
    const proxy = http.request(
      {
        host: "127.0.0.1",
        port: s.port,
        path: req.url,
        method: req.method,
        headers: {
          ...pick(h, allow),
          // Managed grants meter identity bytes. An omitted field permits
          // compression, and a client-selected encoding is untrusted.
          ...(managed ? { "accept-encoding": "identity" } : {}),
          ...(app?.value ? { cookie: app.value } : {}),
          connection: "close",
        },
        createConnection: () => upstream,
      },
      (r) => {
        r.on("error", () => peer.destroy());
        const headers = pick(r.headers, responses);
        if (app) {
          try {
            const value = appResponse(r, app.names, req.url);
            if (value) {
              budget -= value.length;
              if (budget < 0 || Number(headers["content-length"] ?? 0) > budget)
                throw Error();
              headers["x-preview-app-set-cookie"] = value;
            }
          } catch {
            r.destroy();
            return reject(502);
          }
        }
        if (
          output &&
          req.method !== "HEAD" &&
          r.statusCode !== 304 &&
          r.statusCode !== 204 &&
          headers["content-length"] !== undefined &&
          !output.fits(Number(headers["content-length"]))
        ) {
          r.destroy();
          return exhausted();
        }
        res.writeHead(r.statusCode, headers);
        r.on("data", (chunk) => {
          if (
            chunk.length > budget ||
            (output && (peer.destroyed || !output.take(chunk.length)))
          ) {
            peer.destroy();
            r.destroy();
            return;
          }
          budget -= chunk.length;
          if (!res.write(chunk)) {
            r.pause();
            res.once("drain", () => r.resume());
          }
        });
        r.on("end", () => res.end());
      },
    );
    proxy.on("error", () => reject(503));
    proxy.on("upgrade", (_, socket) => {
      socket.destroy();
      reject(502);
    });
    req.pipe(proxy);
  }
  const server = http.createServer(
    { requestTimeout: 15000, headersTimeout: 5000 },
    (req, res) => serve(req, res).catch(() => res.destroy()),
  );
  server.maxConnections = 64;
  server.maxRequestsPerSocket = 1;
  server.on("connect", (_, socket) => socket.destroy());
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    upgrade(routes, verify, req, socket, head, managed).catch(() =>
      socket.destroy(),
    );
  });
  return server;
}
