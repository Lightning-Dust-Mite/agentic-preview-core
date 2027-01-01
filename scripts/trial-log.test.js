import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { trialLogDirectory } from "./trial-log.js";

function scratch(t) {
  const home = mkdtempSync(join(tmpdir(), "trial-log-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".local/state"), { recursive: true });
  return home;
}

test("a pre-existing trial log directory becomes private", (t) => {
  const home = scratch(t);
  const dir = join(home, ".local/state/peekfinch");
  mkdirSync(dir);
  chmodSync(dir, 0o755);
  assert.equal(trialLogDirectory(home), dir);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test("a symlink at the trial log directory is refused without changing its target", (t) => {
  const home = scratch(t);
  const target = join(home, "target");
  mkdirSync(target);
  chmodSync(target, 0o755);
  symlinkSync(target, join(home, ".local/state/peekfinch"));
  assert.throws(() => trialLogDirectory(home));
  assert.equal(statSync(target).mode & 0o777, 0o755);
});
