import assert from "node:assert/strict";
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
