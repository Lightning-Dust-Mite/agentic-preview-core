// Called from the install smoke test with a disposable HOME.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer, connect } from "node:net";
import { mkdtempSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const product = join(homedir(), ".local/share/preview");
const { register } = await import(pathToFileURL(join(product, "registry.js")));
const { connectedChecks } = await import(
  pathToFileURL(join(product, "gateway.js"))
);
const root = realpathSync(mkdtempSync(join(homedir(), "app-")));
process.chdir(root);
const git = (...args) =>
  execFileSync("/usr/bin/git", args, { stdio: "ignore" });
git("init", "-b", "primary");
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
