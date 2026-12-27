import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  statSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

const home = realpathSync(mkdtempSync(join(tmpdir(), "preview-ledger-")));
process.env.HOME = home;
const dir = join(home, ".preview-local");
const file = join(dir, "lifecycle.sqlite");
const root = join(home, "project");
const service = {
  name: "demo",
  root,
  seconds: 90,
  host: "private.example.test",
  aud: "a".repeat(64),
  revision: "b".repeat(40),
};
const j = await import("./lifecycle.js");
test.after(() => rmSync(home, { recursive: true, force: true }));
test.beforeEach(() => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
});
function allocate(s = service) {
  return j.allocate(s, "self-hosted", Date.now() + 90000);
}
test("read-only inspection and dry run, private storage and generation fence", () => {
  assert.deepEqual(j.history(root), []);
  assert.throws(() => statSync(dir));
  const record = allocate();
  assert.equal(record.version, 1);
  assert.equal(record.purpose, "pinned-review");
  assert.equal(record.exposure, "self-hosted");
  assert.equal(statSync(file).mode & 0o077, 0);
  const original = readFileSync(file);
  assert.equal(
    j.cleanup(root, record.id, record.generation, false).desired,
    "active",
  );
  assert.deepEqual(readFileSync(file), original);
  assert.throws(
    () => j.cleanup(root, record.id, randomUUID(), true),
    /STALE_GENERATION/,
  );
  assert.throws(
    () => j.cleanup(home, record.id, record.generation, true),
    /NOT_AUTHORIZED/,
  );
  assert.equal(
    j.cleanup(root, record.id, record.generation, true).cleanup,
    "pending",
  );
  const done = j.released(record);
  assert.equal(done.access, "revoked");
  assert.equal(done.cleanup, "verified");
  assert.deepEqual(j.cleanup(root, record.id, record.generation, true), done);
  const replacement = allocate();
  assert.notEqual(record.generation, replacement.generation);
  assert.equal(
    j.cleanup(root, record.id, record.generation, true).cleanup,
    "verified",
  );
  assert.equal(j.observe(replacement).desired, "active");
  for (const text of [root, service.host, service.aud])
    assert.equal(original.includes(text), false);
});
test("bind only the trusted generation and persist review suspension across checkout removal", () => {
  const record = allocate();
  const cfg = {
    root,
    name: service.name,
    url: "https://" + service.host,
    id: record.id,
    generation: record.generation,
    provider: "github",
    projectId: "123",
    botId: 56,
    number: 7,
    head: service.revision,
  };
  assert.throws(() => j.bindReview({ ...cfg, head: "c".repeat(40) }));
  assert.throws(() =>
    j.bindReview({ ...cfg, url: "https://another.example.test" }),
  );
  assert.equal(j.bindReview(cfg).binding.number, 7);
  j.publishedNote(cfg, 41);
  assert.throws(() => j.bindReview({ ...cfg, number: 42 }), /BINDING_CONFLICT/);
  assert.throws(() => j.confirmWithdrawal(cfg, 41), /STALE_GENERATION/);
  rmSync(root, { recursive: true });
  assert.equal(j.requestSuspension(cfg).cleanup, "pending");
  assert.equal(j.inspectReview(cfg).desired, "stopped");
  assert.equal(j.requestSuspension(cfg).cleanup, "pending");
  mkdirSync(root);
  assert.deepEqual(j.history(root), []);
  j.released(record);
  assert.equal(j.requestSuspension(cfg).cleanup, "pending");
  assert.throws(
    () => j.confirmWithdrawal({ ...cfg, generation: randomUUID() }, 41),
    /STALE_GENERATION/,
  );
  assert.throws(
    () => j.confirmWithdrawal({ ...cfg, botId: 23 }, 41),
    /BINDING_CONFLICT/,
  );
  assert.equal(j.confirmWithdrawal(cfg, 41).cleanup, "verified");
  assert.equal(j.requestSuspension(cfg).cleanup, "verified");
  allocate({ ...service, aud: "c".repeat(64) });
  assert.throws(() => j.requestSuspension(cfg), /STALE_GENERATION/);
  assert.throws(() => j.confirmWithdrawal(cfg, 41), /STALE_GENERATION/);
});
test("local borrowed checks never own a process or affect simultaneous review", () => {
  const local = j.allocate(
    { name: service.name, root, seconds: 30 },
    "local",
    Date.now() + 30000,
  );
  const review = allocate();
  assert.equal(local.access, "local");
  assert.equal(local.purpose, "agent-check");
  assert.deepEqual(
    local.resources.map((r) => r.ownership),
    ["borrowed"],
  );
  assert.equal(
    j.cleanup(root, local.id, local.generation, true).resources[0].outcome,
    "retained",
  );
  assert.equal(j.observe(review).desired, "active");
});
test("corrupt or insecure journal prevents new publication without replacing evidence", () => {
  allocate();
  writeFileSync(file, "broken");
  assert.throws(() => allocate(), /JOURNAL_UNAVAILABLE/);
  assert.equal(readFileSync(file, "utf8"), "broken");
});

test("CLI and stdio MCP offline results agree and cannot escape the physical worktree", async () => {
  const { execFileSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } =
    await import("@modelcontextprotocol/sdk/client/stdio.js");
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  const env = { HOME: home, PATH: "/bin:/usr/bin:/usr/sbin" };
  const run = (cwd, ...args) => {
    try {
      return JSON.parse(
        execFileSync(process.execPath, [cli, ...args], { cwd, env }),
      );
    } catch (e) {
      return JSON.parse(e.stdout);
    }
  };
  const { id, generation } = allocate();
  const list = run(root, "list", "--all");
  assert.equal(list.previews[0].id, id);
  assert.deepEqual(run(home, "history"), { previews: [] });
  assert.deepEqual(run(home, "inspect", id), { error: "NOT_AUTHORIZED" });
  assert.deepEqual(run(home, "cleanup", id, randomUUID(), "--apply"), {
    error: "NOT_AUTHORIZED",
  });
  assert.deepEqual(run(root, "owner-history"), { error: "OWNER_REQUIRED" });
  const client = new Client({ name: "fixture", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [cli, "mcp"],
      cwd: root,
      env,
    }),
  );
  try {
    const call = async (op, args = {}) =>
      (await client.callTool({ name: "preview_" + op, arguments: args }))
        .structuredContent;
    assert.deepEqual(await call("history"), list);
    assert.deepEqual(await call("inspect", { id }), run(root, "inspect", id));
    assert.deepEqual(
      await call("cleanup", { id, generation }),
      run(root, "cleanup", id, generation, "--dry-run"),
    );
    assert.equal(
      (await call("cleanup", { id, generation, apply: true })).lifecycle
        .cleanup,
      "pending",
    );
    assert.deepEqual(await call("inspect", { id }), run(root, "inspect", id));
  } finally {
    await client.close();
  }
});

function managedFixture() {
  const device = j.deviceScope({
    management: "management.example.test",
    device: randomUUID(),
  });
  const pending = j.allocate(
    { root, name: "workshop" },
    "managed",
    Date.now() + 90000,
    device,
  );
  const id = randomUUID(),
    generation = randomUUID();
  const target = { id, generation };
  const lifecycle = {
    ...pending,
    ...target,
    lastContact: null,
    access: "unverified",
    resources: [
      { kind: "route", id, ownership: "exclusive", outcome: "active" },
      {
        kind: "device-binding",
        id: generation,
        ownership: "exclusive",
        outcome: "active",
      },
      {
        kind: "application",
        id: generation,
        ownership: "borrowed",
        outcome: "unknown",
      },
      { kind: "tunnel", id, ownership: "shared", outcome: "retained" },
    ],
  };
  const pub = {
    ...target,
    lifecycle,
    expires: Math.floor(Date.parse(lifecycle.expires) / 1000),
  };
  const receipt = (complete) => ({
    ...lifecycle,
    lastContact: lifecycle.observedAt,
    desired: "stopped",
    access: "revoked",
    cleanup: complete ? "verified" : "pending",
    reason: "stopped",
    nextAction: complete ? "none" : "retry",
    resources: lifecycle.resources.map((r) => ({
      ...r,
      outcome:
        r.ownership !== "exclusive"
          ? "retained"
          : complete
            ? "released"
            : "pending",
    })),
  });
  return { pub, pending, device, receipt, target };
}
test("managed stop is not a local receipt and failed readback remains recoverable", async () => {
  const { retryDetached } = await import("./device.js");
  const { pub, pending, device, receipt, target } = managedFixture();
  assert.throws(
    () => j.attachManaged(pending, { ...pub, generation: randomUUID() }),
    /STALE_GENERATION/,
  );
  assert.throws(() =>
    j.attachManaged(pending, {
      ...pub,
      lifecycle: { ...pub.lifecycle, token: "unexpected" },
    }),
  );
  const live = j.attachManaged(pending, pub);
  assert.deepEqual(live, pub.lifecycle);
  j.requestStop(live, "stopped");
  assert.throws(
    () => j.managedFeedback(live, receipt(true)),
    /STALE_GENERATION/,
  );
  j.detachManaged(live, true);
  j.managedFeedback(live, receipt(false));
  assert.equal(j.pendingManaged(device).length, 1);
  const events = [];
  const call = async (op, data) => {
    events.push(op);
    assert.deepEqual(data, target);
    return op === "stop"
      ? { stopped: true, lifecycle: receipt(false) }
      : { detached: true, lifecycle: receipt(true) };
  };
  await retryDetached(call, "different");
  assert.deepEqual(events, []);
  await retryDetached(call, device);
  await retryDetached(call, device);
  assert.deepEqual(events, ["stop", "detached"]);
  assert.deepEqual(j.observe(live), receipt(true));
});
test("managed cleanup keeps the server retry deadline through detachment and a lost reply", async (t) => {
  const { retryDetached } = await import("./device.js");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const after = (ms) => new Date(now + ms).toISOString();
  const { pub, pending, device, receipt, target } = managedFixture();
  const live = j.attachManaged(pending, pub);
  j.requestStop(live, "stopped");
  j.detachManaged(live, true);
  const stop = { ...receipt(false), retryAt: after(10000) };
  assert.deepEqual(j.managedFeedback(target, stop), stop);
  const ack = {
    ...stop,
    retryAt: after(20000),
    resources: stop.resources.map((r) =>
      r.kind === "device-binding" ? { ...r, outcome: "released" } : r,
    ),
  };
  assert.deepEqual(j.managedFeedback(target, ack), ack);
  assert.deepEqual(j.managedFeedback(target, { ...ack, retryAt: null }), ack);
  assert.throws(() => j.managedFeedback(target, { ...ack, retryAt: "later" }), {
    message: "JOURNAL_UNAVAILABLE",
  });
  assert.deepEqual(j.observe(target), ack);
  const calls = [];
  const disputed = {
    ...ack,
    cleanup: "action-required",
    nextAction: "inspect",
    retryAt: after(140000),
  };
  const call = async (op, data) => {
    assert.deepEqual(data, target);
    calls.push(op);
    if (op === "stop") return { stopped: true, lifecycle: disputed };
    if (calls.length === 2) throw Error("LOST_RESPONSE");
    return {
      detached: true,
      lifecycle: { ...receipt(true), retryAt: after(10000) },
    };
  };
  now = Date.parse(ack.retryAt) - 1;
  await retryDetached(call, device);
  assert.deepEqual(calls, []);
  now++;
  await assert.rejects(retryDetached(call, device, target), /LOST_RESPONSE/);
  assert.deepEqual(j.observe(target), disputed);
  // A duplicate offline cleanup cannot resolve an operator dispute.
  for (const scope of [root, null]) {
    assert.throws(
      () => j.cleanup(scope, target.id, randomUUID(), true),
      /STALE_GENERATION/,
    );
    assert.deepEqual(
      j.cleanup(scope, target.id, target.generation, true),
      disputed,
    );
  }
  assert.deepEqual(j.inspect(root, target.id), {
    name: "workshop",
    ...disputed,
  });
  now = Date.parse(disputed.retryAt) - 1;
  await retryDetached(call, device);
  assert.deepEqual(calls, ["stop", "detached"]);
  now++;
  assert.deepEqual(await retryDetached(call, device, target), receipt(true));
  assert.deepEqual(calls, ["stop", "detached", "stop", "detached"]);
  assert.deepEqual(j.managedFeedback(target, ack), receipt(true));
});
test("unconfirmed managed exit cannot be acknowledged or reclaimed after restart", () => {
  const { pub, pending, device, receipt } = managedFixture();
  const live = j.attachManaged(pending, pub);
  j.detachManaged(live, false);
  assert.equal(
    j.managedFeedback(live, receipt(false)).cleanup,
    "action-required",
  );
  assert.throws(
    () => j.managedFeedback(live, receipt(true)),
    /STALE_GENERATION/,
  );
  j.recoverRoutes();
  assert.deepEqual(j.pendingManaged(device), []);
  assert.equal(j.observe(live).cleanup, "action-required");
});

test("do not acknowledge early or cross the device or generation fence", async () => {
  const { retryDetached } = await import("./device.js");
  const { pub, pending, device, receipt, target } = managedFixture();
  const live = j.attachManaged(pending, pub);
  j.requestStop(live, "stopped");
  j.detachManaged(live, true);
  j.managedFeedback(live, receipt(false));
  let count = 0;
  const call = async () => {
    count++;
    throw Object.assign(Error("MANAGED_429"), {
      retryAt: new Date(Date.now() + 60000).toISOString(),
    });
  };
  await assert.rejects(
    retryDetached(call, device, { ...target, generation: randomUUID() }),
    /NO_RETRY_AUTHORITY/,
  );
  await assert.rejects(retryDetached(call, device, target), /MANAGED_429/);
  await retryDetached(call, device);
  assert.equal(count, 1);
  assert.ok(Date.parse(j.observe(live).retryAt) > Date.now());
});
test("unsupported journal versions and capacity refuse new allocations but retain pending work", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const first = allocate();
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA user_version=2");
    assert.throws(() => allocate(), /JOURNAL_UNAVAILABLE/);
    db.exec("PRAGMA user_version=1");
    const row = JSON.parse(db.prepare("SELECT data FROM receipts").get().data);
    const insert = db.prepare("INSERT INTO receipts VALUES (?,?)");
    db.exec("BEGIN IMMEDIATE");
    for (let n = 1; n < 256; n++) {
      row.record.id = randomUUID();
      row.record.generation = randomUUID();
      row.name = "fixture-" + n;
      insert.run(row.record.id, JSON.stringify(row));
    }
    db.exec("COMMIT");
    assert.throws(() => allocate({ ...service, name: "full" }), /JOURNAL_FULL/);
    assert.equal(j.history(root).length, 256);
    assert.equal(
      j.cleanup(root, first.id, first.generation, true).cleanup,
      "pending",
    );
    j.released(first);
    allocate({ ...service, name: "fits" });
    assert.equal(j.history(root).length, 256);
  } finally {
    db.close();
  }
});

test("legacy route-only proof remains pending through receipt compaction", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { id, generation } = allocate();
  const c = {
    id,
    generation,
    name: service.name,
    root,
    url: "https://" + service.host,
    provider: "gitlab",
    projectId: "14",
    number: 5,
    head: service.revision,
    botId: 3,
  };
  j.bindReview(c);
  j.released(c);
  const db = new DatabaseSync(file);
  try {
    const row = JSON.parse(
      db.prepare("SELECT data FROM receipts WHERE id=?").get(id).data,
    );
    delete row.reviewCreation;
    delete row.reviewBot;
    row.record.cleanup = "verified";
    row.record.nextAction = "none";
    row.record.observedAt = new Date(Date.now() - 86400001).toISOString();
    row.record.resources.find((r) => r.kind === "review").outcome = "released";
    db.prepare("UPDATE receipts SET data=? WHERE id=?").run(
      JSON.stringify(row),
      id,
    );
  } finally {
    db.close();
  }
  allocate({ ...service, name: "other", aud: "c".repeat(64) });
  assert.equal(j.inspectReview(c).cleanup, "pending");
  assert.equal(
    j.inspectReview(c).resources.find((r) => r.kind === "review").outcome,
    "pending",
  );
  assert.throws(() => j.confirmWithdrawal(c, null), /BINDING_CONFLICT/);
  assert.throws(() => j.confirmWithdrawal(c, 123), /BINDING_CONFLICT/);
});

test("a restarted owner revokes only the exact managed route without attesting local teardown", async () => {
  const { retryDetached } = await import("./device.js");
  const { pub, pending, device, receipt, target } = managedFixture();
  const config = { name: "workshop", root };
  const live = j.attachManaged(pending, pub);
  const other = managedFixture();
  const sibling = j.attachManaged(other.pending, other.pub);
  const abandoned = j.allocate(config, "managed", Date.now() + 90000, device);
  const local = j.allocate(config, "local", Date.now() + 90000);
  const log = [];
  const stop = async (action, body) => {
    log.push([action, body]);
    return { stopped: true, lifecycle: receipt(false) };
  };
  j.recoverManaged({ ...config, name: "wrong" }, device);
  await retryDetached(stop, device);
  assert.deepEqual(log, []);
  assert.equal(j.observe(live).desired, "active");
  j.recoverManaged(config, device);
  const lost = j.observe(live);
  assert.equal(lost.desired, "stopped");
  assert.equal(lost.access, "unknown");
  assert.equal(lost.cleanup, "action-required");
  await retryDetached(stop, device);
  assert.deepEqual(log, [["stop", target]]);
  const revoked = j.observe(live);
  assert.equal(revoked.access, "revoked");
  assert.equal(revoked.nextAction, "inspect");
  assert.equal(revoked.cleanup, "action-required");
  assert.equal(j.observe(abandoned).access, "unknown");
  assert.equal(j.observe(abandoned).cleanup, "action-required");
  assert.equal(j.observe(sibling).desired, "active");
  assert.equal(j.observe(local).desired, "active");
  j.recoverManaged(config, device);
  await retryDetached(stop, device);
  assert.deepEqual(log, [["stop", target]]);
  assert.deepEqual(j.pendingManaged(device), []);
  assert.throws(
    () => j.managedFeedback(live, receipt(true)),
    /STALE_GENERATION/,
  );
});

test("recovery preserves uncertain supervisor exit and backs off after a lost stop", async (t) => {
  const { retryDetached } = await import("./device.js");
  const { pub, pending, device, receipt, target } = managedFixture();
  const live = j.attachManaged(pending, pub);
  j.detachManaged(live, false);
  let attempts = 0;
  const call = async (action, data) => {
    assert.equal(action, "stop");
    assert.deepEqual(data, target);
    attempts++;
    if (attempts === 1) throw Error("LOST_RESPONSE");
    return { stopped: true, lifecycle: receipt(false) };
  };
  await assert.rejects(retryDetached(call, device, target), /LOST_RESPONSE/);
  j.recoverManaged({ name: "workshop", root }, device);
  await retryDetached(call, device);
  assert.equal(attempts, 1);
  const r = j.observe(live);
  assert.equal(r.access, "unknown");
  assert.ok(Date.parse(r.retryAt) > Date.now());
  t.mock.method(Date, "now", () => Date.parse(r.retryAt));
  await retryDetached(call, device, target);
  assert.equal(attempts, 2);
  assert.equal(j.observe(live).access, "revoked");
  assert.equal(j.observe(live).cleanup, "action-required");
});

test("recover a committed publish with a lost response without storing or replaying the lease", async () => {
  const { retryDetached } = await import("./device.js");
  const { createHash } = await import("node:crypto");
  const { device, receipt, target } = managedFixture();
  const lease = randomUUID();
  const leaseHash = createHash("sha256").update(lease).digest("hex");
  const intent = j.allocate(
    { name: "response", root },
    "managed",
    Date.now() + 90000,
    device,
    lease,
  );
  assert.equal(readFileSync(file).includes(lease), false);
  assert.equal(JSON.stringify(j.history(root)).includes(leaseHash), false);
  j.detachManaged(intent, true);
  const sent = [];
  const call = async (action, body) => {
    sent.push([action, body]);
    if (action === "recover") return { lifecycle: receipt(false) };
    if (action === "stop") return { stopped: true, lifecycle: receipt(false) };
    return { detached: true, lifecycle: receipt(true) };
  };
  await retryDetached(call, "a".repeat(64));
  assert.deepEqual(sent, []);
  const updated = await retryDetached(call, device, intent);
  assert.deepEqual(sent, [
    ["recover", { leaseHash }],
    ["stop", target],
    ["detached", target],
  ]);
  assert.equal(updated.id, target.id);
  assert.equal(j.observe(target).cleanup, "verified");
  assert.throws(() => j.observe(intent), /NOT_AUTHORIZED/);
  await retryDetached(call, device);
  assert.equal(sent.length, 3);
});

test("a lost stop reply preserves a provider dispute recovered after a lost publish", async () => {
  const { retryDetached } = await import("./device.js");
  const { device, receipt, target } = managedFixture();
  const local = j.allocate(
    { name: "response", root },
    "managed",
    Date.now() + 90000,
    device,
    randomUUID(),
  );
  j.detachManaged(local, true);
  const [{ leaseHash }] = j.managedRetries(device);
  const disputed = {
    ...receipt(false),
    cleanup: "action-required",
    nextAction: "inspect",
    retryAt: new Date(Date.now() + 120000).toISOString(),
  };
  const sent = [];
  const call = async (action, body) => {
    sent.push([action, body]);
    if (action === "recover") return { lifecycle: disputed };
    throw Error("LOST_RESPONSE");
  };
  await assert.rejects(retryDetached(call, device, local), /LOST_RESPONSE/);
  assert.throws(() => j.observe(local), /NOT_AUTHORIZED/);
  assert.deepEqual(j.observe(target), disputed);
  assert.deepEqual(
    j.cleanup(root, target.id, target.generation, true),
    disputed,
  );
  await retryDetached(call, device);
  assert.deepEqual(sent, [
    ["recover", { leaseHash }],
    ["stop", target],
  ]);
});

test("unresolved publish after abrupt death can revoke but never confirm detachment", async (t) => {
  const { retryDetached } = await import("./device.js");
  const { device, receipt, target } = managedFixture();
  const s = { name: "workshop", root };
  const intent = j.allocate(
    s,
    "managed",
    Date.now() + 90000,
    device,
    randomUUID(),
  );
  j.recoverManaged(s, device);
  let calls = 0;
  const call = async (action, body) => {
    if (action === "stop") {
      assert.deepEqual(body, target);
      return { stopped: true, lifecycle: receipt(false) };
    }
    assert.equal(action, "recover");
    assert.deepEqual(Object.keys(body), ["leaseHash"]);
    if (++calls === 1) throw Error("CONTROL_DENIED");
    return { stopped: true, lifecycle: receipt(false) };
  };
  await assert.rejects(retryDetached(call, device, intent), /CONTROL_DENIED/);
  await retryDetached(call, device);
  assert.equal(calls, 1);
  assert.equal(j.observe(intent).access, "unknown");
  const due = Date.parse(j.observe(intent).retryAt);
  t.mock.method(Date, "now", () => due);
  await retryDetached(call, device);
  assert.equal(calls, 2);
  assert.equal(j.observe(target).cleanup, "action-required");
  assert.equal(j.observe(target).access, "revoked");
  assert.deepEqual(j.managedRetries(device), []);
});

test("binding an unanswered publication is transactional and fenced to a single owner", async () => {
  const { device, receipt, pub } = managedFixture();
  const s = { name: "workshop", root };
  const make = () =>
    j.allocate(s, "managed", Date.now() + 90000, device, randomUUID());
  const first = make(),
    second = make();
  const live = j.attachManaged(first, pub);
  j.detachManaged(second, true);
  const [{ leaseHash }] = j.managedRetries(device);
  const recover = (value, hash = leaseHash, scope = device) =>
    j.recoverPublication(second, scope, hash, value);
  assert.throws(
    () => recover(receipt(false), leaseHash, "a".repeat(64)),
    /STALE_GENERATION/,
  );
  assert.throws(
    () => recover(receipt(false), "0".repeat(64)),
    /STALE_GENERATION/,
  );
  assert.throws(() => recover(receipt(true)), /STALE_GENERATION/);
  assert.throws(
    () => recover({ ...receipt(false), resources: [] }),
    /JOURNAL_UNAVAILABLE/,
  );
  assert.throws(() => recover(receipt(false)), /JOURNAL_UNAVAILABLE/);
  assert.equal(j.observe(live).desired, "active");
  assert.equal(j.observe(second).access, "unknown");
  assert.equal(j.managedRetries(device)[0].leaseHash, leaseHash);
});

test("older unmatched intents cannot indefinitely starve a later revocation", async (t) => {
  const { retryDetached } = await import("./device.js");
  const { device, receipt, pub, target } = managedFixture();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const add = () => {
    now += 100;
    const intent = j.allocate(
      { name: "workshop", root },
      "managed",
      now + 90000,
      device,
      randomUUID(),
    );
    j.detachManaged(intent, true);
    return intent;
  };
  for (let i = 0; i < 4; i++) add();
  const last = add();
  const proof = j
    .managedRetries(device)
    .find((r) => r.record.id === last.id).leaseHash;
  const call = async (action, body) => {
    if (action === "recover") {
      if (body.leaseHash !== proof) throw Error("CONTROL_DENIED");
      return { lifecycle: pub.lifecycle };
    }
    assert.deepEqual(body, target);
    return action === "stop"
      ? { stopped: true, lifecycle: receipt(false) }
      : { detached: true, lifecycle: receipt(true) };
  };
  await retryDetached(call, device);
  assert.equal(j.observe(last).access, "unknown");
  now += 61000;
  await retryDetached(call, device);
  assert.equal(j.observe(target).cleanup, "verified");
});

test("a delayed duplicate lookup cannot replace a recovered target", async () => {
  const { retryDetached } = await import("./device.js");
  const { device, receipt, pub, target } = managedFixture();
  const intent = j.allocate(
    { name: "workshop", root },
    "managed",
    Date.now() + 90000,
    device,
    randomUUID(),
  );
  j.detachManaged(intent, true);
  const response = Promise.withResolvers();
  const delayed = retryDetached(
    async (action) => {
      assert.equal(action, "recover");
      return response.promise;
    },
    device,
    intent,
  );
  const calls = [];
  await retryDetached(
    async (action, body) => {
      calls.push(action);
      if (action === "recover") return { lifecycle: pub.lifecycle };
      assert.deepEqual(body, target);
      return action === "stop"
        ? { stopped: true, lifecycle: receipt(false) }
        : { detached: true, lifecycle: receipt(true) };
    },
    device,
    intent,
  );
  const replacement = managedFixture();
  response.resolve({ lifecycle: replacement.pub.lifecycle });
  await assert.rejects(delayed, /NOT_AUTHORIZED|STALE_GENERATION/);
  assert.deepEqual(calls, ["recover", "stop", "detached"]);
  assert.equal(j.observe(target).cleanup, "verified");
});

test("only a positive supervised exit and the exact restarted service allow a crash acknowledgement", () => {
  const { device, pub, pending } = managedFixture();
  const live = j.attachManaged(pending, pub);
  const witness = j.watchTransport(live);
  assert.throws(() => j.watchTransport(live));
  assert.equal(JSON.stringify(j.history(root)).includes(witness.nonce), false);
  assert.equal(readFileSync(file).includes(witness.nonce), false);
  assert.throws(() => j.confirmTransport({ ...witness, nonce: randomUUID() }));
  assert.throws(() =>
    j.confirmTransport({ ...witness, generation: randomUUID() }),
  );
  assert.equal(j.pendingManaged(device).length, 0);
  j.confirmTransport(witness);
  assert.throws(() => j.confirmTransport(witness));
  assert.equal(j.pendingManaged(device).length, 0);
  j.recoverManaged({ name: "other", root }, device);
  assert.equal(j.pendingManaged(device).length, 0);
  j.recoverManaged({ name: "workshop", root }, "a".repeat(64));
  assert.equal(j.observe(live).desired, "active");
  j.recoverManaged({ name: "workshop", root }, device);
  const [record] = j.pendingManaged(device);
  assert.equal(record.id, live.id);
  assert.equal(record.generation, live.generation);
  assert.equal(record.cleanup, "pending");
  assert.equal(record.access, "unknown");
  assert.throws(() => j.confirmTransport(witness));
});

test("a missing witness or uncertain owner shutdown never proves detachment", () => {
  const { device, pub, pending } = managedFixture();
  const live = j.attachManaged(pending, pub);
  const witness = j.watchTransport(live);
  j.recoverManaged({ name: "workshop", root }, device);
  assert.throws(() => j.confirmTransport(witness));
  assert.equal(j.observe(live).cleanup, "action-required");
  assert.deepEqual(j.pendingManaged(device), []);
  const other = managedFixture();
  const item = j.attachManaged(other.pending, other.pub);
  const late = j.watchTransport(item);
  j.confirmTransport(late);
  j.detachManaged(item, false);
  j.recoverManaged({ name: "workshop", root }, other.device);
  assert.deepEqual(j.pendingManaged(other.device), []);
  assert.equal(j.observe(item).cleanup, "action-required");
});

async function delayedGrant(t, method, phase, change) {
  const { managedDelivery } = await import("./device.js");
  const { gateway } = await import("./gateway.js");
  const { createServer, get } = await import("node:http");
  const { once } = await import("node:events");
  const { WebSocket } = await import("ws");
  const { pending, pub } = managedFixture();
  const record = j.attachManaged(pending, pub);
  const delivery = managedDelivery(record);
  t.after(() => delivery.close());
  let now = Date.now(),
    forwarded = 0,
    changed = false,
    grant;
  t.mock.method(Date, "now", () => now);
  const cutoff = now + 5000;
  async function wait(at) {
    if (at !== phase) return;
    await Promise.resolve();
    if (change === "cleanup")
      j.cleanup(root, record.id, record.generation, true);
    else now = cutoff;
    changed = true;
  }
  async function listen(server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    return server.address().port;
  }
  const app = createServer((_, res) => {
    forwarded++;
    res.end();
  });
  app.on("upgrade", (_, socket) => {
    forwarded++;
    socket.destroy();
  });
  const host = "demo.example.test";
  const route = {
    service: { host, hmr: "next", port: await listen(app) },
    connections: new Set(),
    active: () => true,
    epoch: () => 1,
    matchesRoot: () => true,
    owned: async () => {
      await wait("ownership");
      return true;
    },
  };
  const redeem = async (_, req) => {
    assert.equal(req.method, method);
    const result = { until: now + 15000, budget: 65536 };
    await wait("redemption");
    grant = delivery.grant(result, () => cutoff);
    return grant;
  };
  const port = await listen(gateway([route], null, redeem));
  const headers = { host, "x-preview-grant": "fixture" };
  if (method === "GET") {
    const request = get({ host: "127.0.0.1", port, headers });
    const [res] = await once(request, "response");
    res.resume();
    assert.equal(res.statusCode, phase === "redemption" ? 403 : 503);
  } else {
    const client = new WebSocket("ws://127.0.0.1:" + port + "/_next/hmr", {
      headers,
      origin: "https://" + host,
    });
    await assert.rejects(once(client, "open"));
  }
  assert.equal(changed, true);
  if (phase === "redemption") assert.equal(grant, undefined);
  else {
    assert.equal(grant.until, cutoff);
    assert.equal(grant.current(), false);
  }
  assert.equal(forwarded, 0);
}
for (const method of ["GET", "WEBSOCKET"])
  for (const phase of ["redemption", "ownership"])
    for (const change of ["cleanup", "expiry"])
      test(
        `managed ${method} denies ${change} during ${phase}`,
        { timeout: 5000 },
        (t) => delayedGrant(t, method, phase, change),
      );

test("a delayed stop cannot retract a released resource on a pending generation", () => {
  for (const kind of ["device-binding", "route"]) {
    const { pending, pub, target, receipt } = managedFixture();
    j.attachManaged(pending, pub);
    j.detachManaged(target, true);
    const earlier = receipt(false);
    const current = {
      ...earlier,
      cleanup: "action-required",
      nextAction: "inspect",
      resources: earlier.resources.map((r) =>
        r.kind === kind ? { ...r, outcome: "released" } : r,
      ),
    };
    j.managedFeedback(target, current);
    // Provider timestamps can have second precision. Receipt order alone is insufficient.
    assert.deepEqual(j.managedFeedback(target, earlier), current);
    const other = {
      ...earlier,
      resources: earlier.resources.map((r) =>
        r.ownership === "exclusive" && r.kind !== kind
          ? { ...r, outcome: "released" }
          : r,
      ),
    };
    assert.deepEqual(j.managedFeedback(target, other), current);
    const later = new Date(Date.now() + 80000).toISOString();
    const held = { ...current, retryAt: later };
    assert.deepEqual(
      j.managedFeedback(target, { ...earlier, retryAt: later }),
      held,
    );
    assert.deepEqual(j.observe(target), held);
    assert.deepEqual(j.managedFeedback(target, receipt(true)), receipt(true));
    assert.deepEqual(j.managedFeedback(target, earlier), receipt(true));
  }
});

test("delivery reads a committed stop from a separate process between grant and dispatch", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { managedDelivery } = await import("./device.js");
  const { pending, pub } = managedFixture();
  const record = j.attachManaged(pending, pub);
  const delivery = managedDelivery(record);
  t.after(() => delivery.close());
  const deadline = Date.now() + 15000;
  const issue = () => delivery.grant({ until: deadline }, () => deadline);
  const grant = issue();
  assert.ok(grant.current());
  j.observe(record, true);
  assert.ok(grant.current());
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import {requestStop} from "./lifecycle.js"; requestStop({id:process.argv[1],generation:process.argv[2]}, "stopped");',
      record.id,
      record.generation,
    ],
    { cwd: import.meta.dirname, env: { HOME: home } },
  );
  assert.equal(grant.current(), false);
  assert.throws(issue, /UNROUTED/);
});

test("delivery fails closed on changed journal identity, permissions, schema or generation", async (t) => {
  const { chmodSync, renameSync } = await import("node:fs");
  const { DatabaseSync } = await import("node:sqlite");
  const { managedDelivery } = await import("./device.js");
  const { pending, pub } = managedFixture();
  const record = j.attachManaged(pending, pub);
  const issue = (delivery) =>
    delivery.grant({ until: Date.now() + 9000 }, () => Date.now() + 15000);
  function open(target = record) {
    const d = managedDelivery(target);
    t.after(() => d.close());
    return d;
  }
  assert.throws(
    () => issue(open({ ...record, generation: randomUUID() })),
    /UNROUTED/,
  );
  const closed = open();
  const stale = issue(closed);
  closed.close();
  assert.equal(stale.current(), false);
  assert.throws(() => issue(closed), /UNROUTED/);
  for (const [path, mode, restore] of [
    [file, 0o640, 0o600],
    [dir, 0o755, 0o700],
    [file, 0o200, 0o600],
  ]) {
    const check = issue(open());
    chmodSync(path, mode);
    try {
      assert.equal(check.current(), false);
    } finally {
      chmodSync(path, restore);
    }
  }
  const check = issue(open());
  const writer = new DatabaseSync(file);
  try {
    writer.exec("PRAGMA user_version=2");
    assert.equal(check.current(), false);
    writer.exec("PRAGMA user_version=1");
  } finally {
    writer.close();
  }
  const active = issue(open());
  renameSync(file, file + ".old");
  writeFileSync(file, readFileSync(file + ".old"), { mode: 0o600 });
  assert.equal(active.current(), false);
  assert.equal(issue(open()).current(), true);
});

// GJ09: a revoked generation whose connector was lost has no supervisor
// witness, so no actor could ever close it locally and each one counted
// toward the 256-row journal forever. The owner may close it only on a
// positive closed-unverified server receipt. It is never reported verified.
async function witnessless() {
  const { retryDetached } = await import("./device.js");
  const fx = managedFixture();
  const config = { name: "workshop", root };
  const live = j.attachManaged(fx.pending, fx.pub);
  j.recoverManaged(config, fx.device);
  await retryDetached(
    async () => ({ stopped: true, lifecycle: fx.receipt(false) }),
    fx.device,
  );
  assert.equal(j.observe(live).access, "revoked");
  assert.equal(j.observe(live).cleanup, "action-required");
  const closed = (over = {}) => {
    const base = fx.receipt(false);
    return {
      ...base,
      cleanup: "closed-unverified",
      nextAction: "none",
      resources: base.resources.map((r) => ({
        ...r,
        outcome:
          r.kind === "route"
            ? "released"
            : r.kind === "device-binding"
              ? "unknown"
              : r.outcome,
      })),
      ...over,
    };
  };
  return { ...fx, live, closed };
}
test("owner close needs a positive closed-unverified receipt and never reports verified", async () => {
  const { live, device, receipt, closed, target } = await witnessless();
  for (const bad of [
    receipt(false),
    receipt(true),
    { ...closed(), access: "unknown" },
  ])
    assert.throws(
      () => j.closeUnverified(target, device, bad),
      /STALE_GENERATION/,
    );
  assert.throws(
    () =>
      j.closeUnverified(
        target,
        j.deviceScope({
          management: "management.example.test",
          device: randomUUID(),
        }),
        closed(),
      ),
    /STALE_GENERATION|NOT_AUTHORIZED/,
  );
  assert.equal(j.observe(live).cleanup, "action-required");
  const done = j.closeUnverified(target, device, closed());
  assert.equal(done.cleanup, "closed-unverified");
  assert.equal(done.nextAction, "none");
  assert.equal(done.access, "revoked");
  assert.deepEqual(j.managedRetries(device), []);
  assert.deepEqual(j.pendingManaged(device), []);
});
test("a closed generation stays closed, ignores late feedback and is compacted after 24 hours", async (t) => {
  const { device, receipt, closed, target } = await witnessless();
  j.closeUnverified(target, device, closed());
  assert.equal(
    j.managedFeedback(target, receipt(true)).cleanup,
    "closed-unverified",
  );
  assert.equal(j.observe(target).cleanup, "closed-unverified");
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 86400001 + 60000);
  j.allocate(
    { root, name: "after-close" },
    "managed",
    now + 86400001 + 150000,
    device,
  );
  assert.throws(() => j.observe(target), /NOT_AUTHORIZED/);
});
test("owner close fails closed when the controller refuses or does not confirm", async () => {
  const { closeUnverifiedWith } = await import("./device.js");
  const { live, device, receipt, closed, target } = await witnessless();
  const refuse = async () => {
    throw Object.assign(new Error("invalid_request"), { status: 400 });
  };
  await assert.rejects(
    closeUnverifiedWith(refuse, device, target),
    /invalid_request/,
  );
  for (const reply of [
    { abandoned: false, lifecycle: receipt(true) },
    { abandoned: true },
    { abandoned: true, lifecycle: receipt(false) },
  ])
    await assert.rejects(
      closeUnverifiedWith(async () => reply, device, target),
      /CLOSE_UNCONFIRMED|STALE_GENERATION/,
    );
  assert.equal(j.observe(live).cleanup, "action-required");
  const calls = [];
  const ok = async (action, body) => {
    calls.push([action, body]);
    return { abandoned: true, lifecycle: closed() };
  };
  const done = await closeUnverifiedWith(ok, device, target);
  assert.equal(done.cleanup, "closed-unverified");
  assert.deepEqual(calls, [["abandon", target]]);
  assert.equal(
    (await closeUnverifiedWith(ok, device, target)).cleanup,
    "closed-unverified",
  );
  assert.equal(calls.length, 1);
});
test("an active or unrevoked generation cannot be closed", async () => {
  const { closeUnverifiedWith } = await import("./device.js");
  const fx = managedFixture();
  const live = j.attachManaged(fx.pending, fx.pub);
  await assert.rejects(
    closeUnverifiedWith(
      async () => assert.fail("no call"),
      fx.device,
      fx.target,
    ),
    /NO_RETRY_AUTHORITY/,
  );
  assert.equal(j.observe(live).desired, "active");
});
test("only the owner close can write closed-unverified, not stop or detach feedback", async () => {
  const { live, closed, target } = await witnessless();
  assert.throws(() => j.managedFeedback(target, closed()), /STALE_GENERATION/);
  assert.equal(j.observe(live).cleanup, "action-required");
});
test("owner close checks every local precondition before asking the controller and rejects weak receipts", async () => {
  const { closeUnverifiedWith } = await import("./device.js");
  const { live, device, closed, target } = await witnessless();
  const stranger = j.deviceScope({
    management: "management.example.test",
    device: randomUUID(),
  });
  await assert.rejects(
    closeUnverifiedWith(
      async () => assert.fail("no controller call"),
      stranger,
      target,
    ),
    /NOT_AUTHORIZED/,
  );
  assert.throws(() => j.closePreflight(target, stranger), /NOT_AUTHORIZED/);
  assert.equal(j.closePreflight(target, device), true);
  const base = closed();
  const without = (kind) => ({
    ...base,
    resources: base.resources.filter((r) => r.kind !== kind),
  });
  const outcome = (kind, outcome) => ({
    ...base,
    resources: base.resources.map((r) =>
      r.kind === kind ? { ...r, outcome } : r,
    ),
  });
  for (const weak of [
    without("device-binding"),
    without("route"),
    outcome("route", "pending"),
    outcome("device-binding", "released"),
  ])
    assert.throws(
      () => j.closeUnverified(target, device, weak),
      /STALE_GENERATION/,
    );
  assert.equal(j.observe(live).cleanup, "action-required");
  assert.equal(
    j.closeUnverified(target, device, base).cleanup,
    "closed-unverified",
  );
});
