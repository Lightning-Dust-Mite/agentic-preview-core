import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  renameSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { register, socketPath, outputMeter } from "./registry.js";
test("static review reads committed blobs, refuses symlinks and only updates active routes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "preview-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function git(...args) {
    return execFileSync("/usr/bin/git", args, {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    }).trim();
  }
  git("init", "-q");
  mkdirSync(join(root, "public"));
  const file = join(root, "public/index.html");
  writeFileSync(file, "approved");
  function commit() {
    git("add", "public");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    return git("rev-parse", "HEAD");
  }
  const service = {
    name: "demo",
    host: "demo.example.test",
    folder: "public",
    reviewers: ["review@example.org"],
    root,
    revision: commit(),
    seconds: 60,
  };
  writeFileSync(file, "dirty");
  const socket = socketPath(root);
  // The owner lookup yields even on a pinned route. Finish a full
  // publish/stop cycle before the previous generation's read resumes.
  const tracked = await register(service, {
    allocate: () => ({ generation: crypto.randomUUID(), cleanup: "active" }),
    requestStop: (r) => ({ ...r, cleanup: "pending" }),
    released: (r) => ({ ...r, cleanup: "verified" }),
    observe: (r) => r,
  });
  const first = await tracked.action("publish");
  await tracked.action("stop");
  const next = tracked.action("publish");
  queueMicrotask(() => tracked.stop());
  const previous = tracked.action("get");
  assert.notEqual(
    (await next).lifecycle.generation,
    first.lifecycle.generation,
  );
  assert.deepEqual(await previous, { error: "CANCELLED" });
  const current = await tracked.action("get");
  assert.equal(current.lifecycle.generation, (await next).lifecycle.generation);
  assert.equal(current.lifecycle.cleanup, "verified");

  const route = await register(service);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const inactive = async () => {
    assert.deepEqual(await route.action("update"), { error: "INACTIVE" });
    assert.equal(route.active(), false);
  };
  await inactive();
  const published = await route.action("publish");
  assert.equal(published.revision, service.revision);
  let result;
  route.render(
    { method: "GET", url: "/" },
    {
      writeHead() {},
      end(body) {
        result = body.toString();
      },
    },
  );
  assert.equal(result, "approved");
  const limited = await register({
    ...service,
    requestLimits: { concurrency: 1, perMinute: 20, burst: 20, outputBytes: 8 },
  });
  await limited.action("publish");
  function read(method) {
    let status, reason;
    limited.render(
      { method, url: "/" },
      {
        writeHead(code, headers) {
          status = code;
          reason = headers["x-preview-error"];
        },
        end() {},
      },
      outputMeter(limited),
    );
    return [status, reason];
  }
  assert.deepEqual(read("HEAD"), [200, undefined]);
  assert.deepEqual(read("GET"), [200, undefined]);
  assert.deepEqual(read("GET"), [403, "output_limit"]);
  await limited.stop();
  now += 1000;
  assert.deepEqual(await route.action("update"), published);
  await route.action("stop");
  await inactive();
  assert.equal((await route.action("publish")).state, "published");
  now += service.seconds * 1000;
  assert.equal((await route.action("get")).state, "stopped");
  await inactive();
  symlinkSync("../index.html", join(root, "public/link.html"));
  await assert.rejects(
    register({ ...service, revision: commit() }),
    /UNSUPPORTED_TREE/,
  );

  const moved = root + "-moved";
  renameSync(root, moved);
  t.after(() => rmSync(moved, { recursive: true, force: true }));
  mkdirSync(root);
  assert.notEqual(socketPath(root), socket);
  for (const op of ["get", "stop", "publish"])
    assert.deepEqual(await route.action(op), { error: "NOT_AUTHORIZED" });
  assert.equal(await route.owned(), false);
  assert.equal(route.active(), false);
});
