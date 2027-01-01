import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeBaseline } from "./trial-baseline.js";

test("baseline files preserve distinct live runs and unknown or dirty revisions", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "trial-results-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const head = "a".repeat(40);
  const run = {
    scope: "LOCAL_SYNTHETIC",
    revision: head,
    environment: { mode: "live", node: process.version },
    firstUsableMs: 1234,
    editMs: 0,
    revokeMs: 320,
    cleanupMs: 345,
    failures: [],
    observedCostUSD: 0,
  };
  const clean = writeBaseline(dir, run);
  const dirty = writeBaseline(dir, { ...run, revision: head + "-dirty" });
  const failure = {
    ...run,
    revision: "unknown",
    revokeMs: null,
    failures: ["revoke"],
  };
  const archive = writeBaseline(dir, failure);
  const read = (path) => JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(read(clean), { ...run, schemaVersion: 1, dirty: false });
  assert.deepEqual(read(dirty), { ...run, schemaVersion: 1, dirty: true });
  assert.deepEqual(read(archive), {
    ...failure,
    schemaVersion: 1,
    dirty: null,
  });
  assert.equal(statSync(clean).mode & 0o077, 0);
});

test("a failed baseline write reports failure and exits without a PASS summary", () => {
  // A regular file as the parent fails even for users who can bypass mode bits.
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { finishTrial } from "./trial-baseline.js";
       finishTrial({ scope: "LOCAL_SYNTHETIC", revision: "unknown", failures: [] }, "trial-baseline.js");`,
    ],
    { cwd: import.meta.dirname, encoding: "utf8" },
  );
  assert.equal(child.status, 1);
  assert.match(child.stderr, /^FAIL baseline file ENOTDIR$/m);
  assert.doesNotMatch(child.stderr, /^PASS\b/m);
  assert.deepEqual(JSON.parse(child.stdout).failures, ["baseline file"]);
});
