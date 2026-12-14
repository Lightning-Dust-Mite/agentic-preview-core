import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, randomBytes } from "node:crypto";
import { test } from "node:test";
import http from "node:http";
import { once } from "node:events";
import { identity, register } from "../registry.js";
import { discover, validate } from "./pair.js";

test("owner pairing validates the pinned management host, key and exact dashboard fields", () => {
  const publicKey = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  }).publicKey.export({ format: "pem", type: "spki" });
  const data = {
    publicKey,
    management: "owner.example",
    previewDomain: "previews.test",
    device: randomUUID(),
    token: randomBytes(32).toString("base64url"),
  };
  assert.deepEqual(validate(JSON.stringify(data), data.management), data);
  for (const fields of [
    { management: "other.example" },
    { previewDomain: data.management },
    { service: {} },
    { tunnel: {} },
    { token: "invalid" },
    { publicKey: publicKey + "extra" },
  ])
    assert.throws(() =>
      validate(JSON.stringify({ ...data, ...fields }), data.management),
    );
});
test("owner discovery only selects one loopback listener of the given process", async (t) => {
  const previous = process.cwd();
  const root = mkdtempSync(join(tmpdir(), "pair-"));
  t.after(() => {
    process.chdir(previous);
    rmSync(root, { recursive: true, force: true });
  });
  process.chdir(root);
  execFileSync("git", ["init", "-q", "-b", "test"]);
  const open = async () => {
    const s = http.createServer().listen(0, "127.0.0.1");
    t.after(() => s.close());
    await once(s, "listening");
    return s.address().port;
  };
  const pid = String(process.pid);
  const port = await open();
  const { service } = await discover("app", pid);
  assert.equal(service.port, port);
  const bound = {
    ...service,
    pairedBranch: service.branch,
    host: "test.example",
    reviewers: ["owner@example.test"],
  };
  const route = await register(bound);
  assert.equal((await route.action("publish")).state, "published");
  execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/changed"]);
  await assert.rejects(identity(bound), /WRONG_BRANCH/);
  assert.equal(await route.owned(), false);
  assert.equal(route.active(), false);
  await assert.rejects(discover("app", pid + ",1"));
  await open();
  await assert.rejects(discover("app", pid));
});
