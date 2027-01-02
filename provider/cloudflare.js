import { tunnelToken } from "../transport.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { config, domain, id } from "../registry.js";

function check(ok, code = "UNEXPECTED_RESPONSE") {
  if (!ok) throw new Error(code);
}
export const cfId = z.string().regex(/^[a-f0-9]{32}$/);
export const resourceId = z
  .string()
  .regex(/^(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/);
export const owner = z
  .strictObject({
    accountId: cfId,
    zoneId: cfId,
    zone: domain,
    team: id,
    device: id,
    token: z.string().regex(/^[A-Za-z0-9_-]{24,256}$/),
    services: z.array(z.record(z.string(), z.unknown())).min(1).max(32),
  })
  .superRefine((c, ctx) => {
    const services = c.services.map((s, i) => ({
      ...s,
      aud: i.toString(16).padStart(64, "0"),
    }));
    if (
      !config.safeParse({ team: c.team, services }).success ||
      c.services.some(
        (s) =>
          "aud" in s ||
          s.host.split(".").slice(1).join(".") !== c.zone ||
          new Set(s.reviewers).size !== s.reviewers.length ||
          s.reviewers.some((e) => e !== e.toLowerCase()),
      )
    )
      ctx.addIssue({ code: "custom", message: "INVALID_SERVICES" });
  });

// Never replay a mutation after a throttle. Persist a deadline instead.
export function retryDeadline(header, now = Date.now()) {
  const hint = header?.trim() ?? "";
  if (/^\d+$/.test(hint)) {
    return Math.min(8640000000000000, now + Math.max(1, Number(hint)) * 1000);
  }
  const date = Date.parse(hint);
  return Number.isFinite(date) && date > now ? date : now + 60000;
}

export function throttled(retryAt) {
  return Object.assign(new Error("CLOUDFLARE_429"), { retryAt });
}

export function client(token, send = fetch) {
  return async function request(path, method = "GET", body) {
    const response = await send("https://api.cloudflare.com/client/v4" + path, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (
      response.status === 404 &&
      method === "GET" &&
      /^\/zones\/[0-9a-f]{32}\/dns_records\/[0-9a-f]{32}$/.test(path)
    ) {
      const data = await response.json();
      if (
        data?.success === false &&
        data.result === null &&
        Array.isArray(data.errors) &&
        data.errors.length === 1 &&
        data.errors[0]?.code === 81044
      )
        return null;
    }
    if (!response.ok) {
      // A stalled cancellation must not delay recording the retry deadline.
      if (!response.bodyUsed) response.body?.cancel().catch(() => {});
      if (response.status === 429)
        throw throttled(retryDeadline(response.headers.get("retry-after")));
      throw Error("CLOUDFLARE_" + response.status);
    }
    const data = await response.json();
    check(
      data?.success === true &&
        "result" in data &&
        (method !== "GET" || data.result !== null) &&
        (data.errors === undefined ||
          (Array.isArray(data.errors) && !data.errors.length)),
      "CLOUDFLARE_REJECTED",
    );
    if (Array.isArray(data.result)) {
      const meta = data.result_info;
      check(
        meta?.page === 1 &&
          meta.count === data.result.length &&
          meta.total_count === data.result.length &&
          (meta.total_pages === undefined ||
            meta.total_pages === 1 ||
            (meta.total_pages === 0 && !data.result.length)),
        "INCOMPLETE_LIST",
      );
    }
    return data.result;
  };
}

function paths(c) {
  const account = "/accounts/" + c.accountId;
  const zone = "/zones/" + c.zoneId;
  return {
    account,
    zone,
    dns: zone + "/dns_records",
    app: account + "/access/apps",
    policy: account + "/access/policies",
    tunnel: account + "/cfd_tunnel",
  };
}

async function unused(path, host, api) {
  const records = await api(path + "?name.exact=" + encodeURIComponent(host));
  check(Array.isArray(records) && records.length === 0, "DNS_CONFLICT");
}
export async function preflight(c, api) {
  const p = paths(c);
  const zone = await api(p.zone);
  check(
    zone.name === c.zone &&
      zone.account?.id === c.accountId &&
      zone.status === "active",
    "WRONG_ZONE",
  );
  const organization = await api(p.account + "/access/organizations");
  check(
    organization.auth_domain === c.team + ".cloudflareaccess.com",
    "WRONG_TEAM",
  );
  const name = "preview-" + c.device;
  const tunnels = await api(p.tunnel + "?is_deleted=false&name=" + name);
  check(Array.isArray(tunnels) && !tunnels.length, "DEVICE_EXISTS");
  const apps = await api(p.app + "?per_page=100");
  const domains = new Set(["*." + c.zone, ...c.services.map((s) => s.host)]);
  for (const a of apps) {
    const names = [
      a.domain,
      ...(a.self_hosted_domains ?? []),
      ...(a.destinations ?? []).map((x) => x.uri),
    ];
    for (const n of names.filter(Boolean)) {
      const h = n.toLowerCase().split("/")[0];
      check(
        !domains.has(h) && !(h.includes("*") && h.endsWith("." + c.zone)),
        "ACCESS_CONFLICT",
      );
    }
  }
  for (const host of domains) await unused(p.dns, host, api);
  return {
    name,
    hosts: c.services.map((s) => s.host),
    resources: {
      tunnel: 1,
      applications: c.services.length,
      policies: c.services.length,
      dns: c.services.length,
    },
  };
}

export function journal(c) {
  return {
    accountId: c.accountId,
    zoneId: c.zoneId,
    device: c.device,
    tag: randomUUID(),
    resources: [],
  };
}

export async function provision(c, api, state, save, output) {
  check(!state.pending && !state.resources.length, "ROLLBACK_REQUIRED");
  const plan = await preflight(c, api);
  const p = paths(c);
  async function create(type, body) {
    state.pending = { type, name: body.name };
    save(state);
    let result;
    try {
      result = await api(p[type], "POST", body);
    } catch (error) {
      if (/^CLOUDFLARE_(400|401|403|409|422)$/.test(error.message)) {
        delete state.pending;
        save(state);
      }
      throw error;
    }
    const id = resourceId.parse(result.id);
    state.resources.push({ ...state.pending, id });
    delete state.pending;
    save(state);
    const remote = await api(p[type] + "/" + id);
    check(remote.id === id && remote.name === body.name);
    return remote;
  }
  const tunnel = await create("tunnel", {
    name: plan.name,
    config_src: "cloudflare",
  });
  const token = await api(p.tunnel + "/" + tunnel.id + "/token");
  check(tunnelToken.safeParse(token).success, "INVALID_TUNNEL_TOKEN");
  const services = [];
  for (const s of c.services) {
    const name = state.tag + "-" + s.name;
    const policy = await create("policy", {
      name,
      decision: "allow",
      include: s.reviewers.map((email) => ({ email: { email } })),
    });
    check(
      policy.decision === "allow" &&
        policy.include?.length === s.reviewers.length &&
        s.reviewers.every((e) =>
          policy.include.some(
            (rule) => Object.keys(rule).length === 1 && rule.email?.email === e,
          ),
        ),
      "POLICY_MISMATCH",
    );
    const app = await create("app", {
      name,
      type: "self_hosted",
      domain: s.host,
      destinations: [{ type: "public", uri: s.host }],
      policies: [{ id: policy.id, precedence: 1 }],
      session_duration: "15m",
      http_only_cookie_attribute: true,
      app_launcher_visible: false,
    });
    const d = app.destinations;
    check(
      app.type === "self_hosted" &&
        app.http_only_cookie_attribute === true &&
        app.session_duration === "15m" &&
        app.domain === s.host &&
        d?.length === 1 &&
        d[0].uri === s.host &&
        d[0].type === "public" &&
        !d[0].overrides?.length &&
        app.policies?.length === 1 &&
        app.policies[0].id === policy.id,
      "ACCESS_MISMATCH",
    );
    services.push({ ...s, aud: app.aud });
  }
  const connector = config.parse({ team: c.team, services });
  const ingress = services.map((s) => ({
    hostname: s.host,
    service: "http://127.0.0.1:" + connector.listen,
    originRequest: {
      access: { required: true, teamName: c.team, audTag: [s.aud] },
    },
  }));
  ingress.push({ service: "http_status:404" });
  const route = p.tunnel + "/" + tunnel.id + "/configurations";
  await api(route, "PUT", { config: { ingress } });
  const actual = (await api(route)).config.ingress;
  check(
    actual.length === ingress.length &&
      ingress.every((rule, i) => {
        const remote = actual[i],
          auth = remote.originRequest?.access;
        return (
          rule.hostname === remote.hostname &&
          rule.service === remote.service &&
          !remote.path &&
          (!rule.hostname ||
            (auth?.required === true &&
              auth.teamName === c.team &&
              auth.audTag?.length === 1 &&
              auth.audTag[0] === services[i].aud))
        );
      }),
    "INGRESS_MISMATCH",
  );
  for (const s of services) {
    await unused(p.dns, s.host, api);
    const content = tunnel.id + ".cfargotunnel.com";
    const dns = await create("dns", {
      type: "CNAME",
      name: s.host,
      content,
      comment: state.tag,
      proxied: true,
      ttl: 1,
    });
    check(
      dns.type === "CNAME" &&
        dns.proxied === true &&
        dns.content === content &&
        dns.comment === state.tag,
    );
  }
  output(connector, token);
  return plan;
}

// A successful delete can precede removal. Check the exact provider ID.
// An unavailable or incomplete inventory is never a cleanup receipt.
async function removed(c, api, entry) {
  const { type, id, name } = entry;
  const base = paths(c)[type];
  if (type === "dns") {
    if ((await api(base + "/" + id)) !== null) return false;
    const rows = await api(base + "?name.exact=" + encodeURIComponent(name));
    return Array.isArray(rows) && rows.length === 0;
  }
  if (type === "tunnel") {
    const filter = base + "?uuid=" + id + "&is_deleted=";
    const history = await api(filter + "true");
    const current = await api(filter + "false");
    check(
      Array.isArray(history) &&
        Array.isArray(current) &&
        history.length + current.length === 1,
      "REMOVAL_UNVERIFIED",
    );
    const item = history[0] ?? current[0];
    check(
      item?.id === id &&
        item.name === name &&
        item.account_tag === c.accountId &&
        item.tun_type === "cfd_tunnel",
      "RESOURCE_CHANGED",
    );
    if (current.length) {
      check(item.deleted_at == null, "REMOVAL_UNVERIFIED");
      return false;
    }
    check(
      z.iso.datetime({ offset: true }).safeParse(item.deleted_at).success,
      "REMOVAL_UNVERIFIED",
    );
    return true;
  }
  const records = await api(base + "?per_page=100");
  check(
    Array.isArray(records) &&
      records.every(
        (row) =>
          resourceId.safeParse(row?.id).success && typeof row.name === "string",
      ),
    "REMOVAL_UNVERIFIED",
  );
  return !records.some((row) => row.id === id || row.name === name);
}

function checkIdleTunnel(c, entry, info) {
  check(
    info?.id === entry.id &&
      entry.name === "preview-" + c.device &&
      info.name === entry.name &&
      info.deleted_at == null &&
      info.account_tag === c.accountId &&
      info.tun_type === "cfd_tunnel" &&
      info.config_src === "cloudflare",
    "RESOURCE_CHANGED",
  );
  check(
    Array.isArray(info.connections) &&
      info.connections.length === 0 &&
      ["inactive", "down"].includes(info.status),
    "STOP_TUNNEL_FIRST",
  );
}

// A lost POST response leaves a pending record. Never guess the remote ID.
export async function rollback(c, api, state, save) {
  check(
    c.accountId === state.accountId &&
      c.zoneId === state.zoneId &&
      c.device === state.device,
    "WRONG_DEVICE",
  );
  const p = paths(c);
  const last = state.resources.at(-1);
  if (last?.deleting === true) {
    check(
      !state.pending &&
        ["dns", "app", "policy", "tunnel"].includes(last.type) &&
        resourceId.safeParse(last.id).success &&
        typeof last.name === "string" &&
        (last.type !== "tunnel" ||
          (state.resources.length === 1 &&
            last.name === "preview-" + c.device)),
      "INVALID_JOURNAL",
    );
    if (await removed(c, api, last)) {
      state.resources.pop();
      save(state);
    }
  }
  if (state.resources.length) {
    const tunnel = state.resources[0];
    check(tunnel.type === "tunnel" && resourceId.safeParse(tunnel.id).success);
    const path = p.tunnel + "/" + tunnel.id;
    const info = await api(path);
    checkIdleTunnel(c, tunnel, info);
    const configPath = path + "/configurations";
    await api(configPath, "PUT", {
      config: { ingress: [{ service: "http_status:404" }] },
    });
    const rules = (await api(configPath)).config.ingress;
    check(
      rules.length === 1 && rules[0].service === "http_status:404",
      "DENY_RULE_FAILED",
    );
  }
  check(!state.pending, "CHECK_PENDING_CREATE");
  while (state.resources.length) {
    const entry = state.resources.at(-1);
    const { type, id, name } = entry;
    check(
      ["dns", "app", "policy", "tunnel"].includes(type) &&
        resourceId.safeParse(id).success,
    );
    const path = p[type] + "/" + id;
    const remote = await api(path);
    check(remote?.id === id && remote.name === name, "RESOURCE_CHANGED");
    if (type === "dns")
      check(
        remote.comment === state.tag &&
          remote.type === "CNAME" &&
          remote.content === state.resources[0].id + ".cfargotunnel.com",
        "RESOURCE_CHANGED",
      );
    if (type === "app" || type === "policy")
      check(name.startsWith(state.tag + "-"), "RESOURCE_CHANGED");
    if (type === "app") await api(path + "/revoke_tokens", "POST");
    if (type === "policy") check(remote.app_count === 0, "POLICY_IN_USE");
    if (type === "tunnel") {
      check(state.resources.length === 1, "INVALID_JOURNAL");
      checkIdleTunnel(c, entry, remote);
    }
    entry.deleting = true;
    save(state);
    await api(path, "DELETE");
    check(await removed(c, api, entry), "REMOVAL_UNVERIFIED");
    state.resources.pop();
    save(state);
  }
}
