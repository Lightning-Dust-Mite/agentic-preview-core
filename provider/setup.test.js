import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

test("first-use errors identify the owner setting without exposing its contents", (t) => {
  const home = mkdtempSync(join(tmpdir(), "preview-setup-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, ".preview-local");
  const file = join(dir, "cloudflare.json");
  const token = randomBytes(24).toString("hex");
  const neverSend =
    "data:text/javascript," +
    encodeURIComponent("globalThis.fetch = () => process.exit(99)");
  function check(code, hint, op = "plan") {
    const r = spawnSync(
      process.execPath,
      ["--import", neverSend, join(import.meta.dirname, "setup.js"), op, file],
      { env: { HOME: home }, encoding: "utf8", timeout: 5000 },
    );
    assert.equal(r.status, 1);
    assert.equal(r.stderr, "");
    for (const value of [token, home, "private.test", "never-leak"])
      assert.ok(!r.stdout.includes(value));
    const { error, check } = JSON.parse(r.stdout);
    assert.equal(error, code);
    assert.match(check, hint);
    assert.equal(existsSync(join(dir, "cloudflare")), false);
  }
  check("OWNER_CONFIG_REQUIRED", /cloudflare.json/);
  mkdirSync(dir, { mode: 0o700 });
  check("OWNER_CONFIG_REQUIRED", /cloudflare.json/, "rollback");
  const save = (text) => writeFileSync(file, text, { mode: 0o600 });
  save('{"token":"never-leak"');
  check("INVALID_OWNER_JSON", /JSON/);
  const service = {
    name: "workshop",
    root: "/never-leak",
    host: "site.private.test",
    pid: 101,
    port: 3000,
    seconds: 90,
    reviewers: ["qa@private.test"],
  };
  const c = {
    accountId: "a".repeat(32),
    zoneId: "b".repeat(32),
    zone: "private.test",
    team: "demo",
    device: "owner",
    token,
    services: [service],
  };
  save(JSON.stringify({ ...c, zoneId: "never-leak" }));
  check("INVALID_OWNER_CONFIG", /zoneId/);
  save(JSON.stringify({ ...c, "never-leak": true }));
  check("INVALID_OWNER_CONFIG", /fields/);
  for (const patch of [
    { port: 999 },
    { host: "site.other.test" },
    { reviewers: [] },
  ]) {
    save(JSON.stringify({ ...c, services: [{ ...service, ...patch }] }));
    check("INVALID_SERVICES", /services/, "apply");
  }
});

test("the example works after the operator fills the private placeholders", async () => {
  const { readFile } = await import("node:fs/promises");
  const { owner } = await import("./cloudflare.js");
  const guide = await readFile(new URL("./README.md", import.meta.url), "utf8");
  const example = JSON.parse(guide.split("```json\n")[1].split("\n```")[0]);
  assert.equal(example.token, "<scoped token>");
  const input = owner.parse({
    ...example,
    accountId: "a".repeat(32),
    zoneId: "b".repeat(32),
    token: randomBytes(24).toString("hex"),
  });
  assert.equal(input.services.length, 1);
  assert.equal(input.services[0].name, "workshop");
});
