import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { socketPathError } from "./registry.js";

test("socket capacity is measured in bytes and includes the exact platform boundary", () => {
  const limit = process.platform === "darwin" ? 103 : 107;
  assert.equal(socketPathError("a".repeat(limit)), undefined);
  assert.equal(
    socketPathError("a".repeat(limit - 1) + "é").error,
    "SOCKET_PATH_TOO_LONG",
  );
});

const cli = join(import.meta.dirname, "cli.js");
const setup = join(import.meta.dirname, "provider/setup.js");
const guard =
  "--import=data:text/javascript," +
  encodeURIComponent(`
  import { Server, Socket } from "node:net";
  Server.prototype.listen = Socket.prototype.connect = globalThis.fetch =
    () => process.exit(99);
`);

test("long home fails before provisioning or opening sockets, while rollback and offline history work", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pf-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "owner".repeat(15));
  const env = { HOME: home };
  const local = join(home, ".preview-local"),
    file = join(local, "cloudflare.json"),
    state = join(local, "cloudflare");
  mkdirSync(local, { recursive: true, mode: 0o700 });
  const guide = readFileSync(
    join(import.meta.dirname, "provider/README.md"),
    "utf8",
  );
  const sample = JSON.parse(guide.split("```json\n")[1].split("\n```")[0]);
  Object.assign(sample, {
    accountId: "a".repeat(32),
    zoneId: "b".repeat(32),
    token: randomBytes(32).toString("hex"),
  });
  writeFileSync(file, JSON.stringify(sample), { mode: 0o600 });
  function run(status, ...args) {
    const r = spawnSync(process.execPath, [guard, ...args], {
      env,
      cwd: dir,
      timeout: 5000,
      encoding: "utf8",
    });
    assert.equal(r.status, status);
    assert.ok(!r.stdout.includes(home) && !r.stdout.includes(sample.token));
    return JSON.parse(r.stdout);
  }
  const issue = run(1, setup, "plan", file);
  assert.equal(issue.error, "SOCKET_PATH_TOO_LONG");
  assert.match(issue.check, /shorter/i);
  assert.deepEqual(run(1, setup, "apply", file), issue);
  assert.equal(existsSync(state), false);
  for (const args of [
    ["start"],
    ["serve", file],
    ["pair", "control.example.test", "workshop", "12345"],
    ["managed", file],
    ["list"],
    ["doctor"],
    ["publish", "workshop"],
  ])
    assert.deepEqual(run(1, cli, ...args), issue);
  const history = run(0, cli, "list", "--all");
  assert.deepEqual(history, { previews: [] });
  const client = new Client({ name: "fixture", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [guard, cli, "mcp"],
      env,
      cwd: dir,
    }),
  );
  try {
    const call = async (name, args = {}) =>
      (await client.callTool({ name, arguments: args })).structuredContent;
    assert.deepEqual(await call("preview_list"), issue);
    assert.deepEqual(
      await call("preview_publish", { name: "workshop" }),
      issue,
    );
    assert.deepEqual(await call("preview_history"), history);
  } finally {
    await client.close();
  }
  mkdirSync(state, { mode: 0o700 });
  const { accountId, zoneId, device } = sample;
  const journal = join(state, "journal.json");
  writeFileSync(
    journal,
    JSON.stringify({
      accountId,
      zoneId,
      device,
      tag: randomUUID(),
      resources: [],
    }),
    { mode: 0o600 },
  );
  assert.deepEqual(run(0, setup, "rollback", file), { rolledBack: true });
  assert.equal(existsSync(journal), false);
});
