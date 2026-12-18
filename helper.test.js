import { ChildProcess, execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import {
  openSync,
  closeSync,
  readFileSync,
  readlinkSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { test } from "node:test";
import { identity, selectedGit, linuxGeneration } from "./registry.js";

test("a bounded Linux ownership helper sees the app's higher socket descriptor", async (t) => {
  if (process.platform !== "linux") return t.skip("Linux helper only");
  const soft = readFileSync("/proc/self/limits", "utf8").match(
    /^Max open files\s+(\d+)\s+/m,
  );
  if (!(Number(soft?.[1]) >= 8192))
    return t.skip("needs a high descriptor limit");
  const listener = createServer();
  t.after(() => listener.close());
  const handles = [];
  try {
    for (let i = 0; i <= 4096; i++) handles.push(openSync("/dev/null", "r"));
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
  } finally {
    for (const fd of handles) closeSync(fd);
  }
  const target = {
    pid: process.pid,
    port: listener.address().port,
    root: process.cwd(),
  };
  assert.ok(await identity(target));
  await assert.rejects(identity({ ...target, root: "/" }), /OWNER_MISMATCH/);
});

test("only selected root-owned Command Line Tools can replace the Git shim", async () => {
  const shim = "/usr/bin/git";
  const path = "/Library/Developer/CommandLineTools/usr/bin/git";
  const selection = async () => path;
  const seen = [];
  const safe = (file) => {
    seen.push(file);
    return {
      uid: 0,
      mode: 0o755,
      isFile: () => file === path,
      isDirectory: () => file !== path,
    };
  };
  assert.equal(await selectedGit(selection, safe), path);
  assert.deepEqual(seen, [
    "/Library",
    "/Library/Developer",
    "/Library/Developer/CommandLineTools",
    "/Library/Developer/CommandLineTools/usr",
    "/Library/Developer/CommandLineTools/usr/bin",
    path,
  ]);
  for (const changed of [
    { uid: 501 },
    { mode: 0o775 },
    { mode: 0o757 },
    { isDirectory: () => false },
  ]) {
    assert.equal(
      await selectedGit(selection, (file) =>
        file === "/Library/Developer"
          ? { ...safe(file), ...changed }
          : safe(file),
      ),
      shim,
    );
  }
  assert.equal(
    await selectedGit(selection, (file) => ({
      ...safe(file),
      isFile: () => false,
    })),
    shim,
  );
  assert.equal(await selectedGit(async () => "/opt/git", safe), shim);
  assert.equal(
    await selectedGit(async () => {
      throw Error();
    }, safe),
    shim,
  );
  assert.equal(
    await selectedGit(selection, () => {
      throw Error();
    }),
    shim,
  );
});

test("Linux binds the verified listener to its kernel start tick", async (t) => {
  if (process.platform !== "linux") return t.skip("Linux only");
  const listener = createServer();
  t.after(() => listener.close());
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const old = process.title;
  try {
    // A task name may contain spaces and a closing parenthesis.
    process.title = "pf ) sandbox";
    const expected = readFileSync("/proc/self/stat", "utf8")
      .replace(/^[\s\S]*\) /, "")
      .split(" ")[19];
    assert.match(expected, /^[0-9]+$/);
    const target = {
      root: process.cwd(),
      port: listener.address().port,
      pid: process.pid,
    };
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const ns = readlinkSync("/proc/self/ns/pid");
    const generation = await identity(target);
    assert.match(generation, /^linux:[a-f0-9]{64}$/);
    assert.equal(generation, linuxGeneration(boot, ns, expected));
    const next = (boot[0] === "0" ? "1" : "0") + boot.slice(1);
    assert.notEqual(generation, linuxGeneration(next, ns, expected));
    assert.notEqual(generation, linuxGeneration(boot, "pid:[1]", expected));
    assert.notEqual(
      generation,
      linuxGeneration(boot, ns, String(BigInt(expected) + 1n)),
    );
    for (const args of [
      ["", ns, expected],
      [boot, "", expected],
      [boot, ns, ""],
    ])
      assert.throws(() => linuxGeneration(...args), /OWNER_MISMATCH/);
    await assert.rejects(identity({ ...target, pid: 0 }), /OWNER_MISMATCH/);
  } finally {
    process.title = old;
  }
});

test("check a live Linux worktree in one Git invocation and notice changes", async (t) => {
  if (process.platform !== "linux") return t.skip("Linux only");
  const old = process.cwd();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "preview-branch-")));
  t.after(() => {
    process.chdir(old);
    rmSync(root, { recursive: true, force: true });
  });
  process.chdir(root);
  const git = (...args) =>
    execFileSync("/usr/bin/git", args, {
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    });
  git("init", "-q", "-b", "work");
  const server = createServer();
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const service = {
    pid: process.pid,
    root,
    port: server.address().port,
    pairedBranch: "work",
  };
  const stamp = await identity(service);
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "fixture",
  );
  const calls = t.mock.method(ChildProcess.prototype, "spawn");
  assert.equal(await identity(service), stamp);
  assert.equal(
    calls.mock.calls.filter((c) => c.arguments[0].file === "/usr/bin/git")
      .length,
    1,
  );
  calls.mock.restore();
  git("checkout", "-q", "-b", "other");
  await assert.rejects(identity(service), /WRONG_BRANCH/);
  git("checkout", "-q", "work");
  git("tag", "work");
  await assert.rejects(identity(service), /WRONG_BRANCH/);
  git("checkout", "-q", "--detach", "HEAD");
  await assert.rejects(identity(service));
});
