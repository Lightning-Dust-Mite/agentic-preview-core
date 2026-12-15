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
import { register, socketPath } from "./registry.js";
test("static review reads committed blobs and refuses symlinks", async (t) => {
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
    folder: "public",
    reviewers: ["review@example.org"],
    root,
    revision: commit(),
    seconds: 60,
  };
  writeFileSync(file, "dirty");
  const socket = socketPath(root);
  const route = await register(service);
  assert.equal((await route.action("publish")).revision, service.revision);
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
