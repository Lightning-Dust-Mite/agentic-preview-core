import { createHash, randomUUID } from "node:crypto";
import { importSPKI, jwtVerify } from "jose";
import { z } from "zod";
import { mkdirSync, realpathSync } from "node:fs";
import { listenLocal } from "./ipc.js";
import { retryDeadline } from "./provider/cloudflare.js";
import {
  checkDir,
  directory,
  domain,
  id,
  identity,
  privateJSON,
  register,
} from "./registry.js";
import { gateway } from "./gateway.js";
import { once } from "node:events";
import { transport, startTunnel } from "./transport.js";
const settings = z.strictObject({
  management: domain,
  tunnel: transport.optional(),
  generation: z.string().min(1).max(128).optional(),
  previewDomain: domain,
  device: z.uuid(),
  token: z.string().regex(/^[\w-]{43}$/),
  publicKey: z.string(),
  service: z.strictObject({
    name: id,
    branch: z.string().regex(/^[A-Za-z0-9_./-]{1,128}$/),
    pid: z.int().positive(),
    root: z.string().startsWith("/"),
    port: z
      .int()
      .min(1024)
      .max(65535)
      .refine((x) => x !== 48971 && x !== 48972),
    seconds: z.int().min(30).max(86400),
  }),
});
function api({ management, token }, signal) {
  return async (action, data) => {
    const request = await fetch(
      "https://" + management + "/api/device/" + action,
      {
        method: "POST",
        redirect: "error",
        signal:
          action === "tunnel"
            ? AbortSignal.any([signal, AbortSignal.timeout(60000)])
            : AbortSignal.timeout(3500),
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify(data),
      },
    );
    if (request.status === 429) {
      const deadline = retryDeadline(request.headers.get("retry-after"));
      await request.body?.cancel().catch(() => {});
      throw Object.assign(Error("MANAGED_429"), {
        retryAt: new Date(deadline).toISOString(),
      });
    }
    if (!request.ok) throw Error("CONTROL_DENIED");
    return request.json();
  };
}
export async function authorizeDevice(
  config,
  publication,
  key,
  call,
  token,
  req,
) {
  const { payload: p } = await jwtVerify(token, key, {
    issuer: "https://" + config.management,
    audience: config.device,
    subject: publication.id,
    algorithms: ["ES256"],
    typ: "JWT",
    maxTokenAge: 15,
    requiredClaims: ["exp", "iat", "jti", "bytes", "generation"],
  });
  const target = req.url;
  const method = req.method;
  const host = req.headers.host;
  const bytes = Number(req.headers["content-length"] || 0);
  if (
    p.exp - p.iat > 15 ||
    p.host !== publication.host ||
    host !== p.host ||
    method !== p.method ||
    p.targetHash !== createHash("sha256").update(target).digest("hex") ||
    !Number.isSafeInteger(p.bytes) ||
    p.bytes < bytes ||
    !Number.isSafeInteger(p.generation)
  )
    throw Error("GRANT_MISMATCH");
  const result = await call("redeem", { token, host, method, target });
  if (
    result.id !== publication.id ||
    result.expires !== p.exp ||
    Number(result.bytes) !== p.bytes
  )
    throw Error("REDEMPTION_DENIED");
  return { until: p.exp * 1000, budget: p.bytes - bytes };
}
// A local tunnel and an allocation alone cannot confirm route installation.
// Only the current heartbeat can attest to the route for this lease.
export function managedStatus(
  name,
  pub,
  healthy,
  ack,
  expires,
  now = Date.now(),
) {
  if (
    ack.expires !== pub.expires ||
    expires <= now ||
    expires > pub.expires * 1000
  )
    throw Error("INVALID_LEASE");
  const routed = healthy === true && ack.routed === true;
  return {
    name,
    kind: "live-worktree",
    managed: true,
    state: routed ? "published" : "unrouted",
    ...(routed ? { url: "https://" + pub.host } : {}),
    expires: new Date(expires).toISOString(),
    remoteHealth: "unverified",
  };
}

// A cached heartbeat cannot override a more recent redemption throttle.
export function leaseResult(status, op, redeemAfter, now = Date.now()) {
  if (now < redeemAfter) {
    return {
      name: status.name,
      managed: true,
      state: "throttled",
      error: "MANAGED_429",
      retryAt: new Date(redeemAfter).toISOString(),
    };
  }
  if (!status.url && op !== "get") return { error: "UNROUTED" };
  return status;
}

export async function managed(path) {
  const cfg = privateJSON(path, settings);
  const s =
    cfg.generation === undefined
      ? cfg.service
      : { ...cfg.service, pairedBranch: cfg.service.branch };
  if (realpathSync(s.root) !== s.root) throw Error("WORKTREE_MISMATCH");
  const key = await importSPKI(cfg.publicKey, "ES256");
  const startup = new AbortController();
  const call = api(cfg, startup.signal);
  const generation = await identity(s);
  if (cfg.generation !== undefined && generation !== cfg.generation)
    throw Error("OWNER_CHANGED");
  const lease = randomUUID();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  checkDir(directory);
  let pub,
    route,
    acquired,
    connection,
    ipc,
    timer,
    shutdown,
    expiryTimer,
    status,
    expires;
  let ready = false,
    validUntil = 0;
  const routes = [];
  let redeemAfter = 0;
  const server = gateway(routes, null, async (token, req) => {
    if (!ready || !status.url || Date.now() >= validUntil)
      throw Error("UNROUTED");
    if (Date.now() < redeemAfter) throw Error("CONTROL_DENIED");
    try {
      return await authorizeDevice(cfg, pub, key, call, token, req);
    } catch (error) {
      if (error.message === "MANAGED_429") {
        redeemAfter = Math.max(redeemAfter, Date.parse(error.retryAt));
        console.error(
          JSON.stringify({ error: "MANAGED_429", retryAt: error.retryAt }),
        );
      }
      throw error;
    }
  });
  server.listen(48971, "127.0.0.1");
  await once(server, "listening");
  let cancelled = false;
  const interrupt = () => {
    cancelled = true;
    startup.abort();
    connection?.stop();
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    ipc = await listenLocal([{ service: s, action }], () => ready);
    if (cancelled) throw Error("CANCELLED");
    pub = await call("publish", {
      lease,
      key: s.name,
      branch: s.branch,
      ttlSeconds: s.seconds,
    });
    const { host } = z
      .object({
        id: z.uuid(),
        host: domain,
        expires: z.int(),
        routed: z.boolean(),
      })
      .parse(pub);
    if (
      host !== pub.id + "." + cfg.previewDomain ||
      pub.expires * 1000 <= Date.now()
    )
      throw Error("INVALID_BINDING");
    acquired = pub.id;
    if (cancelled) throw Error("CANCELLED");
    if (generation !== (await identity(s))) throw Error("OWNER_CHANGED");
    route = await register({ ...s, host, reviewers: ["device"] });
    if (cfg.tunnel) {
      connection = await startTunnel(
        cfg.tunnel,
        pub,
        lease,
        call,
        server,
        () => cancelled,
      );
      connection.exited.then(() => {
        if (shutdown || cancelled) return;
        cancelled = true;
        // Startup will reject after its pending operation. Never report a
        // published URL from an acknowledgement for a departed tunnel.
        if (!ready) return;
        console.error(JSON.stringify({ error: "TUNNEL_OFFLINE" }));
        process.exitCode = 1;
        return stop();
      });
      if (!(await route.owned()) || pub.expires * 1000 <= Date.now())
        throw Error("BINDING_EXPIRED");
    }
    if (cancelled) throw Error("CANCELLED");
    routes.push(route);
    const started = await route.action("publish");
    if (started.error || cancelled) throw Error("START_FAILED");
    expires = Math.min(pub.expires * 1000, Date.parse(started.expires));
    await beat();
    if (cancelled || shutdown) throw Error("CANCELLED");
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    expiryTimer = setTimeout(stop, expires - Date.now());
    ready = true;
    console.log(JSON.stringify({ id: pub.id, ...status }));
    return stop;
  } catch (error) {
    await stop();
    throw error;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }

  // Agents only inspect the existing lease. Never invoke the registry's
  // publish/update paths after startup, even during a concurrent stop.
  async function action(op) {
    if (op === "stop") return stop();
    if (op === "check") return { error: "NOT_AUTHORIZED" };
    if (op === "suspend") return { error: "MANAGED_REVIEW_UNSUPPORTED" };
    if (
      !route.active() ||
      !(await route.owned()) ||
      (connection && !(await connection.ready())) ||
      Date.now() >= validUntil ||
      !ready
    ) {
      await stop();
      return { error: "UNAVAILABLE" };
    }
    return leaseResult(status, op, redeemAfter);
  }

  function stop() {
    return (shutdown ??= cleanup());
  }
  async function cleanup() {
    ready = false;
    clearTimeout(timer);
    clearTimeout(expiryTimer);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    route?.stop();
    ipc?.close();
    // Keep the denied gateway bound until our own tunnel is gone.
    await connection?.stop();
    server.close();
    server.closeAllConnections();
    if (!acquired) return;
    try {
      const result = await call("stop", { id: acquired });
      if (result.stopped !== true) throw Error();
      return { name: s.name, state: "stopped", managed: true };
    } catch (error) {
      const result = {
        error: "STOP_UNCONFIRMED",
        ...(error.retryAt ? { retryAt: error.retryAt } : {}),
      };
      console.error(JSON.stringify(result));
      process.exitCode = 1;
      return result;
    }
  }
  async function beat() {
    const now = Date.now();
    if (!route.active() || now >= pub.expires * 1000 || !(await route.owned()))
      throw Error("SERVICE_OFFLINE");
    const healthy = connection ? await connection.ready() : false;
    if ((connection && !healthy) || shutdown || cancelled)
      throw Error("TUNNEL_OFFLINE");
    const ack = await call("heartbeat", { id: pub.id, healthy });
    if (
      !route.active() ||
      !(await route.owned()) ||
      (connection && !(await connection.ready()))
    )
      throw Error("BINDING_LOST");
    if (shutdown || cancelled) throw Error("CANCELLED");
    validUntil = Math.min(expires, now + 30000);
    if (validUntil <= Date.now()) throw Error("EXPIRED");
    status = managedStatus(s.name, pub, healthy, ack, expires);
    timer = setTimeout(
      () =>
        beat().catch((error) => {
          if (shutdown) return;
          console.error(
            JSON.stringify(
              error.retryAt
                ? { error: "MANAGED_429", retryAt: error.retryAt }
                : { error: "UNAVAILABLE" },
            ),
          );
          process.exitCode = 1;
          return stop();
        }),
      10000,
    );
  }
}
