import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { selfHostedRetry } from "../registry.js";
import { randomUUID, randomBytes } from "node:crypto";
import {
  owner,
  client,
  journal,
  preflight,
  provision,
  rollback,
} from "./cloudflare.js";

const c = owner.parse({
  token: randomBytes(20).toString("hex"),
  accountId: "1".repeat(32),
  zoneId: "2".repeat(32),
  zone: "example.test",
  team: "dev",
  device: "desktop",
  services: ["one", "two"].map((name, i) => ({
    name,
    root: "/project",
    host: name + ".example.test",
    reviewers: [name + "@example.test"],
    port: 3000 + i,
    pid: 321 + i,
    seconds: 90,
    ...(i === 0
      ? {
          websocketPath: "/events",
          requestLimits: {
            concurrency: 8,
            perMinute: 600,
            burst: 20,
            webSockets: 2,
            reviewerWebSockets: 1,
            outputBytes: 10000000,
            reviewerOutputBytes: 6000000,
            perReviewer: 7,
            reviewerStarts: { perMinute: 300, burst: 10 },
          },
        }
      : {}),
  })),
});

test("documented request limits fit a browser load and reload beside a socket", () => {
  const guide = readFileSync(new URL("./README.md", import.meta.url), "utf8");
  const section = guide.split("### Optional request limits")[1];
  const example = JSON.parse(section.split("```json")[1].split("```")[0]);
  const { services } = owner.parse({
    ...c,
    services: [{ ...c.services[0], ...example }],
  });
  const route = { service: services[0], connections: new Set() };
  const socket = {};
  assert.equal(selfHostedRetry(route, 0, socket), 0);
  route.connections.add(socket);
  // Budget for 300 assets, HTML, script, two interactions and a favicon.
  // Admit both loads without depending on elapsed time for a refill.
  const starts = 2 * 305;
  for (let i = 0; i < starts; i += 6) {
    const batch = Array.from({ length: Math.min(6, starts - i) }, () => ({}));
    for (const peer of batch) {
      assert.equal(selfHostedRetry(route, 0), 0);
      route.connections.add(peer);
    }
    for (const peer of batch) route.connections.delete(peer);
  }
  for (let i = starts + 1; i < services[0].requestLimits.burst; i++)
    assert.equal(selfHostedRetry(route, 0), 0);
  assert.equal(selfHostedRetry(route, 0), 1);
  assert.equal(selfHostedRetry(route, 100), 0);
  assert.equal(selfHostedRetry(route, 100), 1);
});

function fixture() {
  const tombstones = new Map();
  const db = new Map(),
    calls = [];
  const key = randomBytes(64).toString("base64");
  async function api(path, method = "GET", body) {
    calls.push({ path, method, body });
    if (path === "/zones/" + c.zoneId)
      return { name: c.zone, status: "active", account: { id: c.accountId } };
    if (path.endsWith("/organizations"))
      return { auth_domain: "dev.cloudflareaccess.com" };
    if (path.includes("?")) {
      const [base, query] = path.split("?");
      const params = new URLSearchParams(query);
      if (params.has("uuid")) {
        const key = base + "/" + params.get("uuid");
        const row = (params.get("is_deleted") === "true" ? tombstones : db).get(
          key,
        );
        return row ? [row] : [];
      }
      return [...db.entries()]
        .filter(
          ([key, item]) =>
            key.startsWith(base + "/") &&
            (!params.has("name.exact") ||
              params.get("name.exact") === item.name),
        )
        .map(([, item]) => item);
    }
    if (path.includes("/dns_records/") && !db.has(path)) return null;
    if (path.endsWith("/token")) return key;
    if (path.endsWith("/revoke_tokens")) return true;
    if (method === "POST") {
      const id = randomUUID();
      db.set(path + "/" + id, {
        ...body,
        id,
        status: "inactive",
        connections: [],
        account_tag: c.accountId,
        tun_type: "cfd_tunnel",
        app_count: 0,
        aud: randomBytes(32).toString("hex"),
      });
      return { id };
    }
    if (method === "DELETE") {
      if (path.includes("/cfd_tunnel/"))
        tombstones.set(path, {
          ...db.get(path),
          deleted_at: new Date().toISOString(),
        });
      return db.delete(path);
    }
    if (method === "PUT") db.set(path, body);
    assert.ok(db.has(path));
    return db.get(path);
  }
  return { api, calls, key, db };
}

test("owner rejects hosts outside the selected zone and predefined audiences", () => {
  for (const change of [
    { host: "a.other.test" },
    { host: "x.a.example.test" },
    { aud: "a".repeat(64) },
    { reviewers: [] },
    { port: 48971 },
    { port: 48972 },
  ]) {
    assert.equal(
      owner.safeParse({ ...c, services: [{ ...c.services[0], ...change }] })
        .success,
      false,
    );
  }
});
test("dry run uses only reads, blocks existing DNS or Access", async () => {
  const { api, calls } = fixture();
  const r = await preflight(c, api);
  assert.equal(r.resources.tunnel, 1);
  assert.ok(calls.every((x) => x.method === "GET"));
  for (const endpoint of ["dns_records", "access/apps"]) {
    await assert.rejects(
      preflight(c, (path) =>
        path.includes(endpoint) ? [{ domain: "*.example.test" }] : api(path),
      ),
      /CONFLICT/,
    );
  }
});
test("two hosts, one device, separate Access audiences, DNS last, scoped rollback", async () => {
  const { api, calls, key, db } = fixture();
  const state = journal(c),
    saved = [];
  const save = (s) => saved.push(JSON.stringify(s));
  let connector;
  await provision(c, api, state, save, (config, token) => {
    connector = config;
    assert.equal(token, key);
  });
  assert.equal(state.resources.length, 7);
  for (const secret of [key, c.token, "one@example.test"])
    assert.ok(!saved.join("").includes(secret));
  const creates = calls
    .filter((x) => x.method === "POST")
    .map((x) => x.path.split("/").at(-1));
  assert.deepEqual(creates, [
    "cfd_tunnel",
    "policies",
    "apps",
    "policies",
    "apps",
    "dns_records",
    "dns_records",
  ]);
  const rules = calls.find((x) => x.method === "PUT").body.config.ingress;
  assert.equal(rules.length, 3);
  assert.deepEqual(rules[2], { service: "http_status:404" });
  for (const [i, s] of connector.services.entries()) {
    assert.equal(rules[i].service, "http://127.0.0.1:48971");
    assert.deepEqual(rules[i].originRequest.access, {
      required: true,
      teamName: c.team,
      audTag: [s.aud],
    });
  }
  assert.notEqual(connector.services[0].aud, connector.services[1].aud);
  assert.deepEqual(
    connector.services[0].requestLimits,
    c.services[0].requestLimits,
  );
  assert.equal(connector.services[1].requestLimits, undefined);
  assert(!JSON.stringify(calls).includes("requestLimits"));
  assert(!JSON.stringify(calls).includes("reviewerStarts"));
  assert(!JSON.stringify(calls).includes("reviewerWebSockets"));
  const tunnel = [...db.values()][0];
  tunnel.status = "healthy";
  await assert.rejects(rollback(c, api, state, save), /STOP_TUNNEL_FIRST/);
  tunnel.status = "down";
  await rollback(c, api, state, save);
  assert.equal(state.resources.length, 0);
  assert.equal(calls.filter((x) => x.path.endsWith("revoke_tokens")).length, 2);
  assert.equal(calls.filter((x) => x.method === "DELETE").length, 7);
});
test("no DNS on policy drift, safe rollback of completed creates", async () => {
  const { api, calls } = fixture(),
    state = journal(c);
  const changed = async (...args) => {
    const r = await api(...args);
    if (r?.decision) r.decision = "bypass";
    return r;
  };
  await assert.rejects(
    provision(
      c,
      changed,
      state,
      () => {},
      () => {},
    ),
    /POLICY_MISMATCH/,
  );
  assert.ok(
    !calls.some((x) => x.method === "POST" && x.path.endsWith("dns_records")),
  );
  await rollback(c, api, state, () => {});
});
test("lost creation response blocks destructive rollback", async () => {
  const { api, calls } = fixture(),
    state = journal(c);
  const broken = (path, ...args) => {
    if (path.endsWith("/apps")) throw Error("network");
    return api(path, ...args);
  };
  await assert.rejects(
    provision(
      c,
      broken,
      state,
      () => {},
      () => {},
    ),
    /network/,
  );
  assert.equal(state.pending.type, "app");
  await assert.rejects(
    rollback(c, api, state, () => {}),
    /CHECK_PENDING_CREATE/,
  );
  assert.ok(!calls.some((x) => x.method === "DELETE"));
});
test("API transport disallows redirects and incomplete list results", async () => {
  const api = client(c.token, async (url, options) => {
    assert.equal(new URL(url).origin, "https://api.cloudflare.com");
    assert.equal(options.redirect, "error");
    return Response.json({
      success: true,
      result: [],
      result_info: { total_pages: 2 },
    });
  });
  await assert.rejects(api("/test"), /INCOMPLETE_LIST/);
});

for (const [field, value] of [
  ["http_only_cookie_attribute", false],
  ["http_only_cookie_attribute", undefined],
  ["session_duration", "24h"],
  ["session_duration", undefined],
]) {
  test(
    "reject Access readback with " +
      field +
      "=" +
      value +
      " before ingress or DNS",
    async () => {
      const { api, calls } = fixture(),
        state = journal(c);
      const drift = async (...args) => {
        const result = await api(...args);
        if (result?.type === "self_hosted")
          return { ...result, [field]: value };
        return result;
      };
      await assert.rejects(
        provision(
          c,
          drift,
          state,
          () => {},
          () => assert.fail("unexpected credentials"),
        ),
        /ACCESS_MISMATCH/,
      );
      assert.ok(
        !calls.some(
          (x) =>
            x.method === "PUT" ||
            (x.method === "POST" && x.path.endsWith("dns_records")),
        ),
      );
      await rollback(c, api, state, () => {});
      assert.equal(state.resources.length, 0);
    },
  );
}

test("reject an unusable tunnel token before Access and DNS changes", async () => {
  const { api, db } = fixture();
  const state = journal(c);
  const invalid = (path, ...rest) =>
    path.endsWith("/token") ? "!".repeat(64) : api(path, ...rest);
  await assert.rejects(
    provision(
      c,
      invalid,
      state,
      () => {},
      () => assert.fail("unexpected output"),
    ),
    /INVALID_TUNNEL_TOKEN/,
  );
  assert.deepEqual(
    state.resources.map((r) => r.type),
    ["tunnel"],
  );
  await rollback(c, api, state, () => {});
  assert.equal(state.resources.length, 0);
  assert.equal(db.size, 1);
  const [[path, deny]] = db;
  assert.ok(path.endsWith("/configurations"));
  assert.deepEqual(deny.config.ingress, [{ service: "http_status:404" }]);
});

test("never clear a journal entry on an acknowledged but ineffective delete", async () => {
  const { api } = fixture();
  const state = journal(c);
  await provision(
    c,
    api,
    state,
    () => {},
    () => {},
  );
  const last = state.resources.at(-1);
  const stale = (path, method, body) =>
    method === "DELETE" ? { id: last.id } : api(path, method, body);
  await assert.rejects(
    rollback(c, stale, state, () => {}),
    /REMOVAL_UNVERIFIED/,
  );
  assert.equal(state.resources.length, 7);
  assert.equal(state.resources.at(-1).id, last.id);
});

for (const type of ["dns", "app", "policy", "tunnel"]) {
  test(
    "resume after a lost " + type + " DELETE response without deleting twice",
    async () => {
      const { api, calls } = fixture();
      let persisted;
      const save = (state) => {
        persisted = JSON.stringify(state);
      };
      const state = journal(c);
      await provision(c, api, state, save, () => {});
      const target = state.resources.findLast((row) => row.type === type);
      const deletes = () =>
        calls.filter(
          (row) =>
            row.method === "DELETE" && row.path.endsWith("/" + target.id),
        ).length;
      const lost = async (path, method, body) => {
        const result = await api(path, method, body);
        if (method === "DELETE" && path.endsWith("/" + target.id))
          throw Error("LOST_REPLY");
        return result;
      };
      await assert.rejects(rollback(c, lost, state, save), /LOST_REPLY/);
      assert.equal(deletes(), 1);
      assert.equal(JSON.parse(persisted).resources.at(-1).deleting, true);
      const resumed = JSON.parse(persisted);
      await rollback(c, api, resumed, save);
      assert.equal(deletes(), 1);
      assert.deepEqual(JSON.parse(persisted).resources, []);
      await rollback(c, api, resumed, save);
      assert.equal(calls.filter((row) => row.method === "DELETE").length, 7);
    },
  );
}

test("an ambiguous deletion receipt cannot release the last resource", async () => {
  const { api, calls } = fixture();
  const state = journal(c);
  await provision(
    c,
    api,
    state,
    () => {},
    () => {},
  );
  for (const invalid of [
    () => [],
    ([r]) => [{ ...r, deleted_at: "bad" }],
    ([r]) => [{ ...r, name: "other" }],
    ([r]) => [{ ...r, id: randomUUID() }],
    ([r]) => [{ ...r, account_tag: "3".repeat(32) }],
    ([r]) => [r, r],
  ]) {
    const broken = async (path, ...args) => {
      const result = await api(path, ...args);
      return path.endsWith("is_deleted=true") ? invalid(result) : result;
    };
    await assert.rejects(
      rollback(c, broken, state, () => {}),
      /REMOVAL_UNVERIFIED|RESOURCE_CHANGED/,
    );
    assert.equal(state.resources.length, 1);
    assert.equal(state.resources[0].deleting, true);
  }
  await rollback(c, api, state, () => {});
  assert.equal(state.resources.length, 0);
  assert.equal(calls.filter((row) => row.method === "DELETE").length, 7);
});

test("only an exact DNS not-found response and complete lists can prove absence", async () => {
  const path = "/zones/" + c.zoneId + "/dns_records/" + "3".repeat(32);
  const data = { success: false, result: null, errors: [{ code: 81044 }] };
  const response = (value) =>
    client(c.token, async () => Response.json(value, { status: 404 }));
  assert.equal(await response(data)(path), null);
  for (const other of [
    { ...data, success: true },
    { ...data, result: {} },
    { ...data, errors: [{ code: 10000 }] },
    { ...data, errors: [{ code: 81044 }, { code: 7 }] },
  ])
    await assert.rejects(response(other)(path), /CLOUDFLARE_404/);
  await assert.rejects(response(data)(path, "DELETE"), /CLOUDFLARE_404/);
  await assert.rejects(
    response(data)("/accounts/" + c.accountId + "/access/apps/" + randomUUID()),
    /CLOUDFLARE_404/,
  );
  for (const state of [
    { page: 2 },
    { count: 1 },
    { total_count: 1 },
    { total_pages: 2 },
  ]) {
    const api = client(c.token, async () =>
      Response.json({
        success: true,
        result: [],
        result_info: {
          page: 1,
          count: 0,
          total_count: 0,
          total_pages: 1,
          ...state,
        },
      }),
    );
    await assert.rejects(api("/list"), /INCOMPLETE_LIST/);
  }
});

test("an empty successful DNS read cannot stand in for confirmed removal", async () => {
  const path = "/zones/" + c.zoneId + "/dns_records/" + "3".repeat(32);
  for (const fields of [
    { result: null },
    {
      result: [],
      result_info: { page: 1, count: 0, total_count: 0 },
      errors: [{ code: 81044 }],
    },
  ]) {
    const api = client(c.token, async () =>
      Response.json({ success: true, ...fields }),
    );
    await assert.rejects(api(path), /CLOUDFLARE_REJECTED/);
  }
});

test("an incomplete connection snapshot cannot authorize a provider write", async () => {
  const { api, db, calls } = fixture();
  const state = journal(c);
  await provision(
    c,
    api,
    state,
    () => {},
    () => {},
  );
  delete db.values().next().value.connections;
  const start = calls.length;
  await assert.rejects(
    rollback(c, api, state, () => {}),
    /STOP_TUNNEL_FIRST/,
  );
  assert.deepEqual(
    calls.slice(start).map((row) => row.method),
    ["GET"],
  );
  assert.equal(state.resources.length, 7);
});
