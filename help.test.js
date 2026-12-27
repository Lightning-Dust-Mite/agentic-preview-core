import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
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
  const { skill, codex, claudeCode } = owner.agentSetup;
  assert.equal(skill, "~/.local/share/preview/skills/private-preview/SKILL.md");
  assert.equal(
    codex,
    'codex mcp add preview -- "$HOME/.local/bin/preview" mcp',
  );
  assert.equal(
    claudeCode,
    'claude mcp add --scope local preview -- "$HOME/.local/bin/preview" mcp',
  );
  const readme = readFileSync(join(import.meta.dirname, "README.md"), "utf8");
  for (const text of [skill, codex, claudeCode])
    assert.ok(readme.includes(text));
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

test("version reports the installed package version offline", () => {
  const { version } = JSON.parse(
    readFileSync(join(import.meta.dirname, "package.json"), "utf8"),
  );
  const result = run("--version");
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.output), { version });
});

test("help and version accept no extra arguments or owner commands", () => {
  for (const arg of ["help", "-h", "--help", "--version", "unknown"]) {
    const result = run(arg, "extra");
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.output).error, "INVALID_ARGUMENT");
  }
  const owner = run("owner-history", "--help");
  assert.equal(owner.status, 1);
  assert.equal(JSON.parse(owner.output).error, "OWNER_REQUIRED");
});

test("pair explains service aliases before asking for any device settings", () => {
  for (const args of [
    ["Packing List"],
    ["Packing", "List"],
    ["PeekFinch"],
    ["service".repeat(6)],
  ]) {
    const result = run("pair", "owner.example", ...args, "1234");
    assert.equal(result.status, 1);
    const failure = JSON.parse(result.output);
    assert.equal(failure.error, "PAIRING_FAILED");
    assert.match(failure.check, /packing-list/);
    assert.match(failure.check, /lowercase/);
    assert.match(failure.check, /40/);
    for (const input of args) assert.ok(!result.output.includes(input));
  }
});

test("owners can recover a lost managed acknowledgement from offline help", () => {
  const { owner, worktree } = JSON.parse(run("--help").output);
  const { inspect, retry, when } = owner.managedRecovery;
  assert.equal(inspect, "preview inspect ID");
  assert.equal(retry, "preview retry ID GENERATION");
  assert.match(when, /original paired device/);
  assert.match(when, /retryAt/);
  assert.match(when, /nextAction/);
  assert.match(owner.managedRecovery.stopIf, /inspect.*NO_RETRY_AUTHORITY/);
  assert.doesNotMatch(JSON.stringify(worktree), /preview retry/);
  assert.deepEqual(JSON.parse(run("retry", "ID", "GENERATION").output), {
    error: "OWNER_REQUIRED",
  });
});

test("owner close is offline-discoverable, owner-terminal only and never promises verified", () => {
  const { owner, worktree } = JSON.parse(run("--help").output);
  assert.match(owner.managedRecovery.close, /^preview close ID GENERATION/);
  assert.match(
    owner.managedRecovery.close,
    /closed-unverified, never verified/,
  );
  assert.doesNotMatch(JSON.stringify(worktree), /preview close/);
  assert.deepEqual(JSON.parse(run("close", "ID", "GENERATION").output), {
    error: "OWNER_REQUIRED",
  });
});
