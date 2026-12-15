import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { reconcile, transaction } from "./sync.js";

const head = "a".repeat(40);
const config = {
  provider: "github",
  projectId: 73,
  number: 9,
  repo: "owner/sample",
  branch: "topic",
  root: "/offline",
  name: "site",
  url: "https://site.example.test",
  id: randomUUID(),
  generation: randomUUID(),
  head,
  botId: 83,
  token: randomBytes(32).toString("hex"),
};
const current = {
  id: config.id,
  generation: config.generation,
  access: "unverified",
  cleanup: "active",
  purpose: "pinned-review",
};
const tree = () => ({ branch: config.branch, head });
const active = {
  state: "published",
  kind: "git-tree",
  revision: head,
  url: config.url,
  lifecycle: current,
  expires: new Date(Date.now() + 600000).toISOString(),
};

test("a delayed closure cannot suspend a replacement generation with the same name", async () => {
  let stops = 0,
    edits = 0;
  const local = (_, op) => {
    if (op === "get")
      return { ...active, lifecycle: { ...current, generation: randomUUID() } };
    stops++;
    return { state: "suspended" };
  };
  const api = {
    read: async () => ({ closed: true }),
    upsert: async () => edits++,
  };
  const stale = () => {
    throw Error("STALE_GENERATION");
  };
  await assert.rejects(
    reconcile(config, api, local, tree, {
      inspectReview: stale,
      requestSuspension: stale,
    }),
    /STALE_GENERATION/,
  );
  assert.equal(stops + edits, 0);
});

test("offline closure durably records intent before a denied note edit and stays pending on reopen", async () => {
  const db = new DatabaseSync(":memory:");
  const log = [];
  let record = current,
    closed = true,
    deny = true;
  const journal = {
    reviewNote: () => undefined,
    inspectReview: () => record,
    requestSuspension(scope) {
      assert.equal(scope.id, current.id);
      assert.equal(scope.generation, current.generation);
      assert.equal(scope.head, head);
      assert.equal(scope.projectId, String(config.projectId));
      assert.equal(scope.token, undefined);
      log.push("intent");
      return (record = { ...record, cleanup: "pending", access: "unknown" });
    },
  };
  const api = {
    read: async () => ({ closed, head }),
    upsert: async (message) => {
      assert.ok(!message.includes(config.url));
      log.push("edit");
      if (deny) throw Error("PROVIDER_403");
      return 1;
    },
  };
  const local = () => {
    throw Error("OFFLINE");
  };
  const run = () => reconcile(config, api, local, tree, journal);
  try {
    await assert.rejects(
      transaction(db, config, "delivery", run),
      /PROVIDER_403/,
    );
    assert.deepEqual(log, ["intent", "edit"]);
    deny = false;
    const result = await transaction(db, config, "delivery", run);
    assert.equal(result.cleanup, "pending");
    assert.equal(result.access, "unknown");
    await assert.rejects(transaction(db, config, "delivery", run), /REPLAY/);
    closed = false;
    const reopened = await reconcile(config, api, () => active, tree, journal);
    assert.equal(reopened.cleanup, "pending");
    assert.notEqual(reopened.state, "git-tree");
  } finally {
    db.close();
  }
});

test("missed events trigger bounded rechecks until cleanup is verified", async () => {
  const { poll } = await import("./sync.js");
  let next,
    count = 0;
  const delays = [];
  const stop = poll(
    async () => {
      count++;
      if (count < 6) throw Error("PROVIDER_503");
      return { cleanup: count === 6 ? "pending" : "verified" };
    },
    (callback, ms) => {
      delays.push(ms);
      next = callback;
    },
  );
  for (let i = 0; i < 7; i++) await next();
  assert.deepEqual(
    delays,
    [30000, 60000, 120000, 240000, 300000, 300000, 30000],
  );
  stop();
});

test("hashed replay state migrates without accepting a second review for the same service", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE bindings(review TEXT PRIMARY KEY,service TEXT UNIQUE,url TEXT UNIQUE)",
    );
    db.prepare("INSERT INTO bindings VALUES(?,?,?)").run(
      JSON.stringify([config.provider, config.projectId, config.number]),
      JSON.stringify([config.root, config.name]),
      config.url,
    );
    await transaction(db, config, "one", () => true);
    const row = db.prepare("SELECT service,url FROM bindings").get();
    for (const key of ["service", "url"])
      assert.match(row[key], /^[0-9a-f]{64}$/);
    await assert.rejects(
      transaction(db, { ...config, number: 41 }, "two", () => true),
      /BINDING_CONFLICT/,
    );
    db.exec(
      "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<2048) INSERT INTO deliveries SELECT n FROM seq",
    );
    await transaction(db, config, "last", () => true);
    assert.equal(
      db.prepare("SELECT count(*) AS total FROM deliveries").get().total,
      2048,
    );
  } finally {
    db.close();
  }
});
