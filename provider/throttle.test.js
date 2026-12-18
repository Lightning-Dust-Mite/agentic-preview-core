import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client, retryDeadline } from "./cloudflare.js";

test("a throttle never retries a write or reveals provider content", async () => {
  let calls = 0;
  const request = client("fixture", async () => {
    calls++;
    return new Response("not-for-logs", {
      status: 429,
      headers: { "Retry-After": "42" },
    });
  });
  const start = Date.now();
  await assert.rejects(
    request("/test", "POST", {}),
    (e) => e.message === "CLOUDFLARE_429" && e.retryAt >= start + 42000,
  );
  assert.equal(calls, 1);
  assert.equal(retryDeadline("Sun, 06 Nov 1994 08:49:37 GMT", 0), 784111777000);
  for (const hint of [null, "bad", "Thu, 01 Jan 1970 00:00:00 GMT"])
    assert.equal(retryDeadline(hint, 1000), 61000);
});

test("a failed response is discarded without hiding the provider status", async () => {
  let cancelled = 0;
  const request = client(
    "fixture",
    async () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled++;
            throw Error("not-for-logs");
          },
        }),
        { status: 403 },
      ),
  );
  await assert.rejects(request("/test"), { message: "CLOUDFLARE_403" });
  assert.equal(cancelled, 1);
});

test("a new process respects a plan throttle across apply and rollback", (t) => {
  // Leave space for the worktree socket under the macOS temporary directory.
  const home = mkdtempSync(join(tmpdir(), "p-"));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const dir = join(home, ".preview-local");
  mkdirSync(dir, { mode: 0o700 });
  const file = join(dir, "cloudflare.json");
  const c = {
    accountId: "a".repeat(32),
    zoneId: "b".repeat(32),
    device: "workbench",
    team: "demo",
    zone: "example.test",
    token: randomBytes(24).toString("hex"),
    services: [
      {
        name: "app",
        root: "/project",
        port: 3000,
        pid: 999,
        seconds: 120,
        host: "app.example.test",
        reviewers: ["qa@example.test"],
      },
    ],
  };
  writeFileSync(file, JSON.stringify(c), { mode: 0o600 });
  const shim = join(home, "fixture.mjs");
  writeFileSync(
    shim,
    `import {appendFileSync} from 'node:fs';
    const mark = s => appendFileSync(process.env.HOME + '/calls', s);
    globalThis.fetch = async () => {
      mark('x');
      // A stalled cancellation must not delay saving the cooldown.
      const body = new ReadableStream({ cancel() { mark('c'); return new Promise(() => {}); } });
      return new Response(body, {status:429, headers:{'Retry-After':'300'}});
    };`,
  );
  const deadlines = new Set();
  for (const op of ["plan", "apply", "rollback", "plan"]) {
    let result;
    try {
      execFileSync(
        process.execPath,
        ["--import", shim, "provider/setup.js", op, file],
        { env: { HOME: home }, encoding: "utf8" },
      );
    } catch (error) {
      assert.equal(error.status, 1);
      result = JSON.parse(error.stdout);
    }
    assert.equal(result.error, "CLOUDFLARE_429");
    assert.ok(Date.parse(result.retryAt) > Date.now());
    deadlines.add(result.retryAt);
  }
  assert.equal(deadlines.size, 1);
  assert.equal(readFileSync(join(home, "calls"), "utf8"), "xc");
  assert.equal(
    statSync(join(dir, "cloudflare", "retry-after.json")).mode & 0o777,
    0o600,
  );
});
