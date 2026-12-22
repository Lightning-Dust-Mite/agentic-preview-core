// Called from the install smoke test with a disposable HOME.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { ChildProcess, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer, connect } from "node:net";
import { mkdtempSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Node resolves imported modules to their real path. Match the same helper
// even when the runner exposes HOME through a symlink such as /var on macOS.
const product = realpathSync(join(homedir(), ".local/share/preview"));
const { register, selectedGit } = await import(
  pathToFileURL(join(product, "registry.js"))
);
const { connectedChecks } = await import(
  pathToFileURL(join(product, "gateway.js"))
);
const root = realpathSync(mkdtempSync(join(homedir(), "app-")));
process.chdir(root);
const git = (...args) =>
  execFileSync("/usr/bin/git", args, { stdio: "ignore" });
git("init", "-b", "primary");
const app = createServer();
app.listen(0, "127.0.0.1");
await once(app, "listening");
const port = app.address().port;
const client = connect(port, "127.0.0.1");
const [accepted] = await once(app, "connection");
try {
  const route = await register({
    name: "fixture",
    host: "fixture.example.test",
    pid: process.pid,
    port,
    root,
    seconds: 90,
    pairedBranch: "primary",
    reviewers: ["device"],
  });
  assert.equal((await route.action("publish")).state, "published");
  const check = connectedChecks();
  const start = route.epoch();
  const seen = () => check(route, start, client.localPort);
  // An unborn branch needs the fallback check. It should keep using the
  // verified executable instead of invoking the developer-tools shim twice.
  const selected = await selectedGit();
  const calls = mock.method(ChildProcess.prototype, "spawn");
  try {
    assert.equal(await seen(), true);
    const binaries = calls.mock.calls
      .map((c) => c.arguments[0].file)
      .filter((file) => file.endsWith("/git"));
    assert.ok(binaries.length > 0);
    assert.deepEqual([...new Set(binaries)], [selected]);
  } finally {
    calls.mock.restore();
  }
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "initial",
  );
  assert.deepEqual(await Promise.all([seen(), check(route, start, port)]), [
    true,
    false,
  ]);
  assert(route.active());
  assert.equal(await seen(), true);
  route.connections.add(client);
  git("switch", "-c", "other");
  assert.equal(await seen(), false);
  assert(!route.active());
  assert(client.destroyed);
  assert(route.epoch() > start);
  git("switch", "primary");
  assert(!route.active());
  assert.equal(await check(route, route.epoch(), port), false);
} finally {
  client.destroy();
  accepted.destroy();
  app.close();
}

// A busy app may leave a connected socket in the kernel queue. Release the
// fixture only after the real helper has failed to see that peer twice.
const { Worker } = await import("node:worker_threads");
const gate = new Int32Array(new SharedArrayBuffer(4));
const busy = new Worker(
  `
    const { parentPort, workerData } = require("node:worker_threads");
    const app = require("node:net").createServer();
    app.listen(0, "127.0.0.1", () => {
      parentPort.postMessage(app.address().port);
      Atomics.wait(workerData, 0, 0, 10000);
    });
  `,
  { eval: true, workerData: gate },
);
let peer;
try {
  const [appPort] = await once(busy, "message", {
    signal: AbortSignal.timeout(5000),
  });
  const route = await register({
    name: "busy",
    host: "busy.example.test",
    pid: process.pid,
    port: appPort,
    root,
    seconds: 90,
    reviewers: ["device"],
  });
  assert.equal((await route.action("publish")).state, "published");
  peer = connect(appPort, "127.0.0.1");
  await once(peer, "connect");
  const spawn = ChildProcess.prototype.spawn;
  let checks = 0;
  const hook = mock.method(ChildProcess.prototype, "spawn", function (options) {
    if (options.file === join(product, "darwin-owner")) {
      this.once("close", () => {
        if (++checks === 2) {
          Atomics.store(gate, 0, 1);
          Atomics.notify(gate, 0);
        }
      });
    }
    return spawn.call(this, options);
  });
  try {
    const seen = await connectedChecks()(
      route,
      route.epoch(),
      peer.localPort,
      peer,
    );
    assert.equal(
      seen,
      true,
      "a delayed accept must receive a fresh ownership check",
    );
    assert(checks >= 3 && checks <= 6);
  } finally {
    hook.mock.restore();
    route.stop();
  }
} finally {
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
  peer?.destroy();
  await busy.terminate();
}
