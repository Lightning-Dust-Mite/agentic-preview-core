import { createHash, randomUUID } from "node:crypto";
import { importSPKI, jwtVerify } from "jose";
import { z } from "zod";
import { domain, id, identity, privateJSON, register } from "./registry.js";
import { gateway } from "./gateway.js";
import { once } from "node:events";
import { transport, startTunnel } from "./transport.js";
const settings = z.strictObject({
  management: domain,
  tunnel: transport.optional(),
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
export async function managed(path) {
  const cfg = privateJSON(path, settings);
  const s = cfg.service;
  const key = await importSPKI(cfg.publicKey, "ES256");
  const startup = new AbortController();
  const call = api(cfg, startup.signal);
  const generation = await identity(s);
  const lease = randomUUID();
  let pub, route, acquired, connection;
  const routes = [];
  const server = gateway(routes, null, (token, req) =>
    authorizeDevice(cfg, pub, key, call, token, req),
  );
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
        () => cancelled,
      );
      if (!(await route.owned()) || pub.expires * 1000 <= Date.now())
        throw Error("BINDING_EXPIRED");
    }
    if (cancelled) throw Error("CANCELLED");
    routes.push(route);
  } catch (error) {
    server.close();
    server.closeAllConnections();
    await connection?.stop();
    if (acquired)
      await call("stop", { id: acquired }).catch(() =>
        console.error("STOP_UNCONFIRMED"),
      );
    throw error;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
  const { id, expires } = pub;
  let timer,
    closed = false;
  async function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    route.stop();
    server.close();
    server.closeAllConnections();
    await connection?.stop();
    try {
      await call("stop", { id });
    } catch {
      console.error("STOP_UNCONFIRMED");
      process.exitCode = 1;
    }
  }
  async function beat() {
    try {
      if (
        !route.active() ||
        Date.now() >= expires * 1000 ||
        !(await route.owned())
      )
        return stop();
      const healthy = connection ? await connection.ready() : false;
      await call("heartbeat", { id, healthy });
      if (connection && !healthy) return stop();
      if (!closed) timer = setTimeout(beat, 10000);
    } catch {
      await stop();
    }
  }
  try {
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    if ((await route.action("publish")).error) throw Error();
    await beat();
    if (closed) throw Error();
    console.log(
      JSON.stringify({
        id,
        state: connection ? "connected" : "unrouted",
        ...(connection ? { url: "https://" + pub.host } : {}),
        remoteHealth: "unverified",
      }),
    );
    return stop;
  } catch {
    await stop();
    throw Error("MANAGED_START_FAILED");
  }
}
