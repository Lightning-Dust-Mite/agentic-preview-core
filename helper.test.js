import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import { openSync, closeSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { identity } from "./registry.js";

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
