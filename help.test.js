import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Permit reading installed code only. Fail on attempts to reach a connector,
// start a listener or use fetch, even if the CLI catches the resulting error.
const offline = `
  import { Server, Socket } from "node:net";
  Server.prototype.listen = Socket.prototype.connect = globalThis.fetch =
    () => process.exit(99);
`;
function run(...args) {
  const result = spawnSync(
    process.execPath,
    [
      "--permission",
      "--allow-fs-read=" + import.meta.dirname,
      "--import=data:text/javascript," + encodeURIComponent(offline),
      join(import.meta.dirname, "cli.js"),
      ...args,
    ],
    { encoding: "utf8", cwd: tmpdir(), env: { HOME: tmpdir() }, timeout: 5000 },
  );
  assert.equal(result.error, undefined);
  return { status: result.status, output: result.stdout };
}

test("help is deterministic and separates owner setup from worktree actions", () => {
  const result = run("--help");
  assert.equal(result.status, 0);
  for (const alias of ["help", "-h"]) assert.deepEqual(run(alias), result);
  const { owner, worktree } = JSON.parse(result.output);
  assert.equal(
    owner.selfHostedGuide,
    "~/.local/share/preview/provider/README.md",
  );
  assert.equal(owner.start, "preview start");
  assert.equal(worktree.mcp, "preview mcp");
  assert.deepEqual(worktree.live, [
    "preview list",
    "preview doctor",
    "preview publish NAME",
    "preview get NAME",
    "preview update NAME",
    "preview share NAME",
    "preview stop NAME",
  ]);
  assert.deepEqual(worktree.offline, [
    "preview list --all",
    "preview inspect ID",
    "preview cleanup ID GENERATION --dry-run",
  ]);
});

test("help accepts no extra arguments or owner commands", () => {
  for (const arg of ["help", "-h", "--help", "unknown"]) {
    const result = run(arg, "extra");
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.output).error, "INVALID_ARGUMENT");
  }
  const owner = run("owner-history", "--help");
  assert.equal(owner.status, 1);
  assert.equal(JSON.parse(owner.output).error, "OWNER_REQUIRED");
});
