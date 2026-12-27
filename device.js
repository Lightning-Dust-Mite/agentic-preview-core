import { hotReloadStatus } from "./websocket.js";
import { appRequest } from "./app-cookies.js";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { importSPKI, jwtVerify } from "jose";
import { z } from "zod";
import { mkdirSync, realpathSync } from "node:fs";
import { listenLocal } from "./ipc.js";
import * as journal from "./lifecycle.js";
import { retryDeadline } from "./provider/cloudflare.js";
import { validEntry } from "./provider/pair.js";
import {
  checkDir,
  directory,
  domain,
  id,
  identity,
  privateJSON,
  register,
} from "./registry.js";
import { gateway, RedeemUnavailable } from "./gateway.js";
import { once } from "node:events";
import { transport, startTunnel } from "./transport.js";
const settings = z.strictObject({
  management: domain,
  serviceAuth: z
    .strictObject({
      management: domain,
      device: z.uuidv4(),
      clientId: z.string().regex(/^[a-f0-9]{32}\.access$/),
      clientSecret: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .optional(),
  tunnel: transport.optional(),
  generation: z.string().min(1).max(128).optional(),
  previewDomain: domain,
  entryDomain: domain.optional(),
  device: z.uuid(),
  token: z.string().regex(/^[\w-]{43}$/),
  publicKey: z.string(),
  service: z.strictObject({
    name: id,
    hmr: z.enum(["vite", "next"]).optional(),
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
// An operator may pin an additional Access credential after human pairing.
// Never source it from the dashboard response, agents, or ambient environment.
export function deviceApi(config, signal) {
  const { management, token, serviceAuth } = settings.parse(config);
  if (
    serviceAuth &&
    (!config.generation ||
      !config.tunnel ||
      !validEntry(config) ||
      config.previewDomain !== "pages.dev" ||
      management !== serviceAuth.management ||
      config.device !== serviceAuth.device)
  )
    throw Error("INVALID_BINDING");
  return async (action, data) => {
    if (
      ![
        "publish",
        "recover",
        "heartbeat",
        "redeem",
        "stop",
        "detached",
        "abandon",
        "tunnel",
      ].includes(action)
    )
      throw Error("CONTROL_DENIED");
    if (
      action === "recover" &&
      (!serviceAuth ||
        typeof data?.leaseHash !== "string" ||
        !/^[0-9a-f]{64}$/.test(data.leaseHash) ||
        Object.keys(data).length !== 1)
    )
      throw Error("CONTROL_DENIED");
    const deadline =
      action === "tunnel"
        ? AbortSignal.any([signal, AbortSignal.timeout(60000)])
        : AbortSignal.timeout(3500);
    function failed(error) {
      if (
        action === "redeem" &&
        deadline.aborted &&
        (error === deadline.reason || error?.name === "AbortError")
      )
        throw new RedeemUnavailable();
      throw error;
    }
    const request = await fetch(
      "https://" + management + "/api/device/" + action,
      {
        method: "POST",
        redirect: "error",
        signal: deadline,
        headers: {
          ...(serviceAuth
            ? {
                "cf-access-client-id": serviceAuth.clientId,
                "cf-access-client-secret": serviceAuth.clientSecret,
              }
            : {}),
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify(data),
      },
    ).catch(failed);
    if (request.ok) return request.json().catch(failed);
    // Report the control decision even if the peer stalls during cleanup.
    request.body?.cancel().catch(() => {});
    if (request.status === 429) {
      const deadline = retryDeadline(request.headers.get("retry-after"));
      throw Object.assign(Error("MANAGED_429"), {
        retryAt: new Date(deadline).toISOString(),
      });
    }
    if (action === "redeem" && request.status === 503)
      throw new RedeemUnavailable();
    throw Error("CONTROL_DENIED");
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
    (method === "WEBSOCKET" &&
      (p.bytes !== 65536 ||
        bytes !== 0 ||
        !Number.isSafeInteger(p.exp) ||
        !Number.isSafeInteger(p.iat) ||
        p.exp <= p.iat ||
        p.exp * 1000 > Date.now() + 15000)) ||
    p.host !== publication.host ||
    host !== p.host ||
    method !== p.method ||
    p.targetHash !== createHash("sha256").update(target).digest("hex") ||
    !Number.isSafeInteger(p.bytes) ||
    p.bytes < bytes ||
    !Number.isSafeInteger(p.generation)
  )
    throw Error("GRANT_MISMATCH");
  if (
    p.appCookies !== undefined &&
    (config.previewDomain !== "pages.dev" ||
      !validEntry(config) ||
      !z.uuidv4().safeParse(publication.id).success ||
      p.host !== publication.id + ".pages.dev" ||
      p.aud !== config.device ||
      !z.uuidv4().safeParse(p.dispatch?.revision).success ||
      typeof p.dispatch?.service !== "string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
        p.dispatch.service,
      ) ||
      !Number.isSafeInteger(p.iat) ||
      !Number.isSafeInteger(p.exp) ||
      p.exp <= p.iat ||
      p.generation < 1)
  )
    throw Error("GRANT_MISMATCH");
  const app = appRequest(req, p.appCookies);
  const budget = p.bytes - bytes - (app?.value?.length ?? 0);
  if (budget < 0) throw Error("GRANT_MISMATCH");
  const result = await call("redeem", { token, host, method, target });
  if (
    result.id !== publication.id ||
    result.expires !== p.exp ||
    Number(result.bytes) !== p.bytes
  )
    throw Error("REDEMPTION_DENIED");
  return { until: p.exp * 1000, budget, ...(app ? { app } : {}) };
}
// A local tunnel and an allocation alone cannot confirm route installation.
// Publish immediately. Spread the next report once per session so devices
// started together do not keep hitting the controller in the same wave.
// No steady-state acceleration, retry, or extension of a lease.
export function renewalDelay(first, draw = randomInt) {
  return first ? draw(1000, 10000) : 10000;
}

// Only the current heartbeat can attest to the route for this lease.
export function managedStatus(
  name,
  pub,
  healthy,
  ack,
  expires,
  now = Date.now(),
  binding,
  previous,
) {
  const pages =
    binding?.previewDomain === "pages.dev" &&
    validEntry(binding) &&
    z.uuidv4().safeParse(pub.id).success &&
    pub.host === pub.id + ".pages.dev" &&
    domain.safeParse(pub.host).success;
  // Assignment can shorten a versioned lease. A subsequent response may
  // never undo a shorter deadline, including one already observed locally.
  const heldUntil = previous?.resumeBefore
    ? Date.parse(previous.resumeBefore)
    : Infinity;
  const versioned = pages && z.uuidv4().safeParse(pub.generation).success;
  if (
    !Number.isSafeInteger(ack.expires) ||
    ack.expires > pub.expires ||
    (!versioned && ack.expires !== pub.expires) ||
    expires > pub.expires * 1000 ||
    !(now < heldUntil)
  )
    throw Error("INVALID_LEASE");
  expires = Math.min(
    expires,
    ack.expires * 1000,
    previous ? Date.parse(previous.expires) : Infinity,
  );
  if (!(now < expires)) throw Error("INVALID_LEASE");
  if (ack.suspended !== undefined || ack.resumeBefore !== undefined) {
    const resume = ack.resumeBefore * 1000;
    if (
      !versioned ||
      healthy !== true ||
      ack.suspended !== true ||
      ack.entryReady !== false ||
      ack.routed !== false ||
      Object.keys(ack).length !== 5 ||
      !Number.isSafeInteger(ack.resumeBefore) ||
      ack.resumeBefore > ack.expires ||
      !(
        now < resume &&
        resume <= now + 120000 &&
        Math.min(expires, resume) <= heldUntil
      )
    )
      throw Error("INVALID_LEASE");
    return {
      name,
      kind: "live-worktree",
      managed: true,
      state: "suspended",
      remoteHealth: "unverified",
      expires: new Date(expires).toISOString(),
      resumeBefore: new Date(Math.min(expires, resume)).toISOString(),
    };
  }
  // A Pages project is a transport identity, never a shareable origin.
  // Derive the link only from the local pairing and the checked publication.
  let url, entryExpires;
  if (
    binding?.previewDomain === "pages.dev" ||
    pub.host.endsWith(".pages.dev")
  ) {
    if (
      healthy === true &&
      ack.routed === false &&
      ack.entryReady === true &&
      Number.isSafeInteger(ack.entryExpires) &&
      ack.entryExpires <= ack.expires &&
      ack.entryExpires * 1000 > now &&
      pages
    ) {
      url = "https://" + binding.entryDomain + "/p/" + pub.id;
      entryExpires = new Date(
        Math.min(expires, ack.entryExpires * 1000),
      ).toISOString();
    }
  } else if (healthy === true && ack.routed === true)
    url = "https://" + pub.host;
  return {
    name,
    kind: "live-worktree",
    managed: true,
    state: url ? "published" : "unrouted",
    ...(url ? { url } : {}),
    ...(entryExpires ? { entryExpires } : {}),
    expires: new Date(expires).toISOString(),
    remoteHealth: "unverified",
  };
}

// A cached heartbeat cannot override a more recent redemption throttle.
export function leaseResult(status, op, redeemAfter, now = Date.now(), route) {
  const inspect = op === "get" || op === "doctor";
  if (now < redeemAfter) {
    return {
      name: status.name,
      managed: true,
      state: "throttled",
      error: "MANAGED_429",
      retryAt: new Date(redeemAfter).toISOString(),
    };
  }
  // The branded assignment can expire between heartbeats. Retain the lease
  // for inspection and cleanup while withdrawing every cached share surface.
  if (
    status.entryExpires !== undefined &&
    !(Date.parse(status.entryExpires) > now)
  ) {
    if (!inspect) return { error: "UNROUTED" };
    const { url, entryExpires, ...rest } = status;
    return { ...rest, state: "unrouted" };
  }
  if (!status.url && !inspect) return { error: "UNROUTED" };
  if (route && status.url && (op === "doctor" || op === "update"))
    return { ...status, hotReload: hotReloadStatus(route) };
  return status;
}

// A retry can acknowledge only a previously observed local detachment.
export async function retryDetached(call, device, selected) {
  const pending = journal
    .managedRetries(device)
    .filter(
      ({ record: r }) =>
        !selected ||
        (r.id === selected.id && r.generation === selected.generation),
    )
    .filter(({ record: r }) => !(Date.parse(r.retryAt) > Date.now()))
    .sort(({ record: a }, { record: b }) =>
      (a.retryAt ?? a.observedAt).localeCompare(b.retryAt ?? b.observedAt),
    );
  if (selected && !pending.length) throw Error("NO_RETRY_AUTHORITY");
  for (const { record, detached, leaseHash } of pending.slice(0, 4)) {
    let target = { id: record.id, generation: record.generation };
    try {
      if (leaseHash) {
        const match = await call("recover", { leaseHash });
        // Resolve is read-only. Consume our exact outstanding intent before
        // any mutation, even if a delayed response refers to a new lease.
        const bound = journal.recoverPublication(
          target,
          device,
          leaseHash,
          match.lifecycle,
        );
        target = { id: bound.id, generation: bound.generation };
      }
      const stop = await call("stop", target);
      if (stop.stopped !== true || !stop.lifecycle)
        throw Error("STOP_UNCONFIRMED");
      const state = journal.managedFeedback(target, stop.lifecycle);
      if (detached && state.cleanup !== "verified") {
        const ack = await call("detached", target);
        if (ack.detached !== true || !ack.lifecycle)
          throw Error("STOP_UNCONFIRMED");
        journal.managedFeedback(target, ack.lifecycle);
      }
      if (selected) return journal.observe(target);
    } catch (error) {
      journal.managedFeedback(
        target,
        null,
        error.retryAt ?? new Date(Date.now() + 60000).toISOString(),
      );
      if (selected || error.retryAt) throw error;
    }
  }
}
export async function retryDevice(id, generation) {
  checkDir(directory);
  const cfg = privateJSON(directory + "/device.json", settings);
  const target = {
    id: z.uuid().parse(id),
    generation: z.uuid().parse(generation),
  };
  const record = journal.observe(target);
  if (record.exposure !== "managed") throw Error("NO_RETRY_AUTHORITY");
  if (journal.terminal(record)) return record;
  if (Date.parse(record.retryAt) > Date.now())
    throw Object.assign(Error("MANAGED_429"), { retryAt: record.retryAt });
  return retryDetached(
    deviceApi(cfg, new AbortController().signal),
    journal.deviceScope(cfg),
    target,
  );
}
// Owner-only. Fails closed: nothing changes locally unless the controller
// answers with a closed-unverified receipt, which it issues only after the
// route is released. This never confirms that the local process is gone.
export async function closeUnverifiedWith(call, device, target) {
  const record = journal.observe(target);
  if (record.exposure !== "managed") throw Error("NO_RETRY_AUTHORITY");
  if (journal.terminal(record)) return record;
  if (record.desired !== "stopped" || record.access !== "revoked")
    throw Error("NO_RETRY_AUTHORITY");
  // Check every local precondition before the controller changes anything.
  journal.closePreflight(target, device);
  const closed = await call("abandon", target);
  if (closed.abandoned !== true || !closed.lifecycle)
    throw Error("CLOSE_UNCONFIRMED");
  return journal.closeUnverified(target, device, closed.lifecycle);
}
export async function closeDevice(id, generation) {
  checkDir(directory);
  const cfg = privateJSON(directory + "/device.json", settings);
  const target = {
    id: z.uuid().parse(id),
    generation: z.uuid().parse(generation),
  };
  return closeUnverifiedWith(
    deviceApi(cfg, new AbortController().signal),
    journal.deviceScope(cfg),
    target,
  );
}
function stillActive(record) {
  try {
    return journal.observe(record).desired === "active";
  } catch {
    return false;
  }
}

// Redemption and the connected socket ownership check can both outlive a
// local cleanup. Check this exact generation again before forwarding bytes.
export function managedDelivery(record) {
  const reader = journal.deliveryReader(record);
  return {
    close: reader.close,
    grant(grant, deadline) {
      const until = Math.min(grant.until, deadline());
      const current = () =>
        deadline() >= until && reader.active() && Date.now() < until;
      if (!current()) throw Error("UNROUTED");
      return { ...grant, until, current };
    },
  };
}

export async function managed(path) {
  const cfg = privateJSON(path, settings);
  if (!validEntry(cfg)) throw Error("INVALID_BINDING");
  if (cfg.service.hmr && (!cfg.generation || !cfg.tunnel))
    throw Error("OWNER_REQUIRED");
  const s =
    cfg.generation === undefined
      ? cfg.service
      : { ...cfg.service, pairedBranch: cfg.service.branch };
  if (realpathSync(s.root) !== s.root) throw Error("WORKTREE_MISMATCH");
  const key = await importSPKI(cfg.publicKey, "ES256");
  const startup = new AbortController();
  const call = deviceApi(cfg, startup.signal);
  const generation = await identity(s);
  if (cfg.generation !== undefined && generation !== cfg.generation)
    throw Error("OWNER_CHANGED");
  const lease = randomUUID();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  checkDir(directory);
  let record,
    delivery,
    versioned = false,
    opening = false,
    watch,
    pub,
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
  function deadline() {
    if (!ready || !status.url) return 0;
    return status.entryExpires
      ? Math.min(validUntil, Date.parse(status.entryExpires))
      : validUntil;
  }
  const server = gateway(routes, null, async (token, req) => {
    const limit = deadline();
    if (!(Date.now() < limit)) throw Error("UNROUTED");
    if (Date.now() < redeemAfter) throw Error("CONTROL_DENIED");
    try {
      const grant = await authorizeDevice(cfg, pub, key, call, token, req);
      return delivery.grant(grant, () => Math.min(limit, deadline()));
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
    const device = journal.deviceScope(cfg);
    ipc = await listenLocal([{ service: s, action }], () => ready);
    if (cancelled) throw Error("CANCELLED");
    journal.recoverManaged(s, device);
    await retryDetached(call, device);
    if (cancelled) throw Error("CANCELLED");
    record = journal.allocate(
      s,
      "managed",
      Date.now() + s.seconds * 1000,
      device,
      cfg.serviceAuth ? lease : undefined,
    );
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
    if (pub.generation !== undefined || pub.lifecycle !== undefined) {
      record = journal.attachManaged(record, pub);
      versioned = true;
    }
    if (cancelled) throw Error("CANCELLED");
    if (generation !== (await identity(s))) throw Error("OWNER_CHANGED");
    delivery = managedDelivery(record);
    route = await register({ ...s, host, reviewers: ["device"] });
    if (cfg.tunnel) {
      opening = true;
      connection = await startTunnel(
        cfg.tunnel,
        pub,
        lease,
        call,
        server,
        () => cancelled,
        versioned ? journal.watchTransport(record) : undefined,
      );
      opening = false;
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
    await beat(true);
    if (cancelled || shutdown || !route.active()) throw Error("CANCELLED");
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    watch = setInterval(() => {
      if (!stillActive(record)) stop();
    }, 250);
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
      // The gateway can retire the local route independently of the journal.
      !route.active() ||
      !ready ||
      // Offline cleanup can commit during the async checks, before the watcher runs.
      !stillActive(record) ||
      Date.now() >= validUntil
    ) {
      await stop();
      return { error: "UNAVAILABLE" };
    }
    return leaseResult(status, op, redeemAfter, Date.now(), route);
  }

  function stop() {
    return (shutdown ??= cleanup());
  }
  async function cleanup() {
    ready = false;
    try {
      delivery?.close();
    } catch {
      /* Keep revocation and cleanup running. */
    }
    clearTimeout(timer);
    clearTimeout(expiryTimer);
    clearInterval(watch);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    try {
      if (record) record = journal.requestStop(record, "stopped");
    } catch {
      /* Local denial must survive storage failure. */
    }
    route?.stop();
    ipc?.close();
    const target = versioned
      ? { id: acquired, generation: record.generation }
      : { id: acquired };
    const revoked = acquired
      ? call("stop", target).catch((error) => ({ error }))
      : null;
    // Keep the denied gateway bound until our own tunnel is gone.
    const exited = connection ? await connection.stop() : !opening;
    const closed = new Promise((resolve) =>
      server.close((error) => resolve(!error)),
    );
    server.closeAllConnections();
    const detached =
      (await closed) && !ipc?.listening && !route?.active() && exited === true;
    try {
      if (record)
        record = journal.detachManaged(
          record,
          detached && (versioned || !acquired),
        );
      if (!acquired) return;
      const result = await revoked;
      if (result.error) throw result.error;
      if (result.stopped !== true) throw Error("STOP_UNCONFIRMED");
      if (versioned) {
        if (!result.lifecycle) throw Error("STOP_UNCONFIRMED");
        record = journal.managedFeedback(record, result.lifecycle);
        if (!detached) throw Error("STOP_UNCONFIRMED");
        const ack = await call("detached", target);
        if (ack.detached !== true || !ack.lifecycle)
          throw Error("STOP_UNCONFIRMED");
        record = journal.managedFeedback(record, ack.lifecycle);
      }
      return {
        name: s.name,
        state: "stopped",
        managed: true,
        ...(versioned ? { lifecycle: record } : {}),
      };
    } catch (error) {
      try {
        if (versioned)
          record = journal.managedFeedback(
            record,
            null,
            error.retryAt ?? new Date(Date.now() + 60000).toISOString(),
          );
      } catch {}
      const result = {
        error: "STOP_UNCONFIRMED",
        ...(error.retryAt ? { retryAt: error.retryAt } : {}),
      };
      console.error(JSON.stringify(result));
      process.exitCode = 1;
      return result;
    }
  }
  async function beat(first = false) {
    const now = Date.now();
    const leaseEnd = status?.resumeBefore
      ? Math.min(expires, Date.parse(status.resumeBefore))
      : expires;
    if (!route.active() || now >= leaseEnd || !(await route.owned()))
      throw Error("SERVICE_OFFLINE");
    const healthy = connection ? await connection.ready() : false;
    if ((connection && !healthy) || shutdown || cancelled)
      throw Error("TUNNEL_OFFLINE");
    record = journal.observe(record);
    if (record.desired !== "active") throw Error("CANCELLED");
    if (!route.active() || Date.now() >= leaseEnd)
      throw Error("SERVICE_OFFLINE");
    const ack = await call("heartbeat", {
      id: pub.id,
      healthy,
      ...(versioned ? { generation: record.generation } : {}),
    });
    if (
      !route.active() ||
      !(await route.owned()) ||
      (connection && !(await connection.ready())) ||
      !route.active()
    )
      throw Error("BINDING_LOST");
    if (shutdown || cancelled) throw Error("CANCELLED");
    status = managedStatus(
      s.name,
      pub,
      healthy,
      ack,
      expires,
      Date.now(),
      cfg,
      status,
    );
    expires = Date.parse(status.expires);
    const cutoff = status.resumeBefore
      ? Date.parse(status.resumeBefore)
      : expires;
    validUntil = Math.min(cutoff, now + 30000);
    if (validUntil <= Date.now()) throw Error("EXPIRED");
    record = journal.observe(record, !status.resumeBefore);
    if (record.desired !== "active") throw Error("CANCELLED");
    if (versioned) status.lifecycle = record;
    clearTimeout(expiryTimer);
    expiryTimer = setTimeout(stop, cutoff - Date.now());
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
      renewalDelay(first),
    );
  }
}
