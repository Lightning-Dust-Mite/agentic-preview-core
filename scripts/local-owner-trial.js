// Run from a trusted checkout. See README for the offline prerequisites.
import { finishTrial } from "./trial-baseline.js";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { homedir, release } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { trialLogDirectory } from "./trial-log.js";

const started = performance.now();
const baseline = process.argv[2] === "--baseline";
const live = baseline || process.argv[2] === "--live";
const elapsed = (from) => Math.round(performance.now() - from);
function revision() {
  const git = (...args) =>
    execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  try {
    const head = git("rev-parse", "HEAD");
    return head + (git("status", "--porcelain") ? "-dirty" : "");
  } catch {
    return "unknown";
  }
}
const result = {
  scope: "LOCAL_SYNTHETIC",
  revision: revision(),
  environment: {
    os: process.platform,
    release: release(),
    arch: process.arch,
    node: process.version,
    mode: live ? "live" : "reload",
  },
  firstUsableMs: null,
  editMs: null,
  revokeMs: null,
  cleanupMs: null,
  failures: [],
  observedCostUSD: 0,
};
const loopback = "127.0.0.1";
const gatewayPort = 48971;
const checkout = process.cwd();
const home = realpathSync(mkdtempSync("/tmp/preview-trial-"));
const root = join(home, "app");
const bin = join(home, ".local/bin/preview");
const env = { HOME: home, TMPDIR: home, PATH: process.env.PATH };
const files = new Map([["/", ["index.html", "text/html"]]]);
const app = http.createServer((req, res) => {
  const file = files.get(req.url);
  if (!file) return res.writeHead(404).end();
  res.setHeader("Content-Type", file[1]);
  res.end(readFileSync(join(root, file[0])));
});

function version(number, instruction) {
  writeFileSync("version.json", JSON.stringify({ number, instruction }));
}

function liveSample() {
  files.set("/poll.js", ["poll.js", "text/javascript"]);
  files.set("/version.json", ["version.json", "application/json"]);
  version(1, "Watch for the next edit without reloading.");
  writeFileSync(
    "index.html",
    `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>PeekFinch live trial</title>
<style>
body { margin: 2rem auto; padding: 1rem; max-width: 32rem; font: 19px/1.5 system-ui; background: #102233; color: white }
output { padding: .25rem .75rem; border-radius: 1rem; background: #a42634 }
output.live { background: #006c4f }
</style>
<main>PeekFinch · Loopback trial<h1>Connecting</h1><output>checking</output><p></p></main>
<script src="/poll.js"></script></html>`,
  );
  // The connector's CSP requires a same-origin script, even for this sample.
  writeFileSync(
    "poll.js",
    `const badge = document.querySelector("output");
async function poll() {
  try {
    const response = await fetch("/version.json", { cache: "no-store" });
    if (!response.ok) throw Error();
    const { number, instruction } = await response.json();
    document.querySelector("h1").textContent = "Version " + number;
    document.querySelector("p").textContent = instruction;
    badge.className = badge.textContent = "live";
  } catch {
    badge.className = badge.textContent = "disconnected";
  }
  setTimeout(poll, 400);
}
poll();`,
  );
}
let browser, connector, exited, installed, port, ready;
let step = "install";
// Let the current bounded operation finish before touching its resources.
const interrupt = new AbortController();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => interrupt.abort(new Error(signal)));
}
const pass = (message) => console.error("PASS", message);
function fail(name, error) {
  result.failures.push(name);
  console.error("FAIL", name, error.code ?? error.name);
  process.exitCode = 1;
}
function cli(op) {
  interrupt.signal.throwIfAborted();
  return JSON.parse(
    execFileSync(bin, [op, "sample"], {
      env,
      cwd: root,
      timeout: 15000,
    }),
  );
}
function stop(generation) {
  const stopped = cli("stop");
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.lifecycle.generation, generation);
  assert.equal(stopped.lifecycle.access, "revoked");
  assert.equal(stopped.lifecycle.cleanup, "verified");
}

async function trial() {
  console.error(
    "LOCAL_SYNTHETIC | Loopback only. Simulated tunnel and Access identity. No phone, cellular, Cloudflare or shared routing tested.",
  );
  assert.equal(process.versions.node.split(".")[0], "24");
  const { chromium } = await import("playwright-core");
  const { exportJWK, generateKeyPair, SignJWT } = await import("jose");
  await checkPort(gatewayPort);
  execFileSync("./install.sh", {
    env: {
      ...env,
      npm_config_offline: "true",
      npm_config_logs_max: "0",
      npm_config_cache: process.env.npm_config_cache || join(homedir(), ".npm"),
    },
    timeout: 90000,
  });
  installed = true;
  pass("./install.sh in a fresh HOME");

  step = "connector";
  interrupt.signal.throwIfAborted();
  mkdirSync(root);
  process.chdir(root);
  execFileSync("git", ["init", "-q", "-b", "main"], { env });
  if (live) liveSample();
  else writeFileSync("index.html", "<h1>First version</h1>");
  app.listen(0, loopback);
  await once(app, "listening");
  port = app.address().port;
  const host = "workshop.test";
  const management = "https://owner.invalid";
  const issuer = "https://trial.cloudflareaccess.com";
  const email = "reviewer@example.org";
  const aud = "a".repeat(64);
  const service = {
    name: "sample",
    root,
    pid: process.pid,
    port,
    host,
    aud,
    reviewers: [email],
    seconds: 180,
  };
  const config = join(home, "connector.json");
  writeFileSync(
    config,
    JSON.stringify({ team: "trial", services: [service] }),
    { mode: 0o600 },
  );

  // Only the connector's JWKS fetch is simulated. Keep the signing key in memory.
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const stub = join(home, "access.mjs");
  writeFileSync(
    stub,
    `globalThis.fetch = async url => {
    if (String(url) !== "${issuer}/cdn-cgi/access/certs") throw Error("Unexpected fetch");
    return Response.json({keys: [${JSON.stringify(await exportJWK(publicKey))}]});
  };`,
  );
  connector = spawn(
    process.execPath,
    ["--import", stub, bin, "serve", config],
    {
      env,
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  exited = new Promise((resolve) => connector.once("close", resolve));
  const output = createInterface({ input: connector.stdout });
  const [line] = await Promise.race([
    once(output, "line", {
      signal: AbortSignal.any([interrupt.signal, AbortSignal.timeout(15000)]),
    }),
    exited.then(() => {
      throw Error("Connector exited before ready");
    }),
    once(connector, "error").then(([error]) => {
      throw error;
    }),
  ]);
  assert.equal(JSON.parse(line).connector, "ready");
  ready = true;
  const published = cli("publish");
  assert.equal(published.state, "published");
  assert.equal(published.url, "https://" + host);
  const generation = published.lifecycle.generation;
  pass("preview serve and preview publish sample");

  step = "browser";
  const signAssertion = () =>
    new SignJWT({ email })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(issuer)
      .setAudience(aud)
      .setSubject("trial")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
  const token = await signAssertion();
  browser = await chromium.launch({
    env,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
  });
  result.environment.chromium = browser.version();
  const owner = await browser.newContext();
  const reviewer = await browser.newContext(
    live
      ? {
          viewport: { width: 390, height: 844 },
          isMobile: true,
          hasTouch: true,
        }
      : {},
  );
  const endpoint = "http://" + loopback + ":" + gatewayPort;
  const pollUrl = published.url + "/version.json";
  const authenticated = { host, "cf-access-jwt-assertion": token };
  // Replace the tunnel, never resolve a preview domain or follow a redirect.
  async function connect(context, headers) {
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (
        url.origin !== published.url ||
        !files.has(url.pathname) ||
        url.search
      )
        return route.abort();
      try {
        const response = await context.request.get(endpoint + url.pathname, {
          headers,
          maxRedirects: 0,
        });
        await route.fulfill({ response });
      } catch {
        await route.abort().catch(() => {});
      }
    });
  }
  await connect(owner, { host });
  await connect(reviewer, authenticated);
  const open = async (page, status, title) => {
    interrupt.signal.throwIfAborted();
    const response = await page.goto(published.url);
    assert.equal(response.status(), status);
    if (title) assert.equal(await page.locator("h1").textContent(), title);
    if (status !== 200) assert.equal((await response.body()).length, 0);
  };
  const page = await reviewer.newPage();
  page.setDefaultTimeout(10000);
  async function seeVersion(number) {
    await page
      .getByRole("heading", { name: "Version " + number, exact: true })
      .waitFor();
    await page.locator("output.live").waitFor();
    assert.ok(await page.locator("p").textContent());
  }
  await open(page, 200, live ? null : "First version");
  if (live) await seeVersion(1);
  const initialDocument = live && (await page.locator("h1").elementHandle());
  result.firstUsableMs = elapsed(started);
  pass(
    live
      ? "Version 1 live in mobile Chromium viewport"
      : "second Chromium context rendered First version",
  );
  step = "isolation";
  await open(await owner.newPage(), 403);
  for (const [headers, expected] of [
    [{ ...authenticated, host: new URL(management).host }, 404],
    [{ ...authenticated, origin: management }, 403],
  ]) {
    const denied = await reviewer.request.get(endpoint, {
      headers,
      maxRedirects: 0,
    });
    assert.equal(denied.status(), expected);
    assert.equal((await denied.body()).length, 0);
  }
  pass("anonymous 403, management Host 404 and cross-origin request 403");

  step = "live edit";
  const edit = performance.now();
  if (live) version(2, "Next, watch the badge while the browser goes offline.");
  else writeFileSync("index.html", "<h1>Edited version</h1>");
  const updated = cli("update");
  assert.equal(updated.url, published.url);
  assert.equal(updated.lifecycle.generation, generation);
  if (live) await seeVersion(2);
  else await open(page, 200, "Edited version");
  result.editMs = elapsed(edit);
  pass(
    live
      ? "Version 2 appeared without reload"
      : "preview update sample and reviewer reload rendered Edited version",
  );
  step = "reconnect";
  // A fulfilled Playwright route would otherwise mask Chromium's offline state.
  await reviewer.setOffline(true);
  await reviewer.unrouteAll({ behavior: "wait" });
  if (live) {
    const failed = await page.waitForEvent(
      "requestfailed",
      (request) => request.url() === pollUrl,
    );
    assert.match(failed.failure().errorText, /ERR_INTERNET_DISCONNECTED/);
    await page.locator("output.disconnected").waitFor();
    version(3, "Back online. Watch for another edit.");
    pass("disconnected badge visible while offline");
  } else await assert.rejects(page.reload(), /ERR_INTERNET_DISCONNECTED/);
  await connect(reviewer, authenticated);
  await reviewer.setOffline(false);
  if (live) {
    await seeVersion(3);
    version(4, "Next, access will stop. Reload must fail.");
    await seeVersion(4);
    assert(await initialDocument.evaluate((heading) => heading.isConnected));
    pass(
      "Version 3 on reconnect and Version 4 after reconnect in the original document",
    );
  } else {
    await open(page, 200, "Edited version");
    pass("reviewer offline reload failed, reconnect rendered Edited version");
  }

  step = "revoke";
  const revoke = performance.now();
  stop(generation);
  if (live) {
    await page.waitForResponse(
      (response) => response.url() === pollUrl && response.status() === 404,
    );
    await page.locator("output.disconnected").waitFor();
    pass("live poll denied with 404 and badge disconnected");
  }
  await open(page, 404);
  result.revokeMs = elapsed(revoke);
  pass("preview stop sample revoked this generation, reviewer received 404");
  step = "stale replay";
  const replacement = cli("publish");
  assert.equal(replacement.url, published.url);
  assert.notEqual(replacement.lifecycle.generation, generation);
  // Revocation excludes the entire second in which stop ran (JWT iat).
  await delay(1000 - (Date.now() % 1000));
  for (const [assertion, status] of [
    [await signAssertion(), 200],
    [token, 403],
  ]) {
    const fresh = await browser.newContext();
    assert.deepEqual(await fresh.cookies(), []);
    await connect(fresh, { host, "cf-access-jwt-assertion": assertion });
    await open(await fresh.newPage(), status);
    await fresh.close();
  }
  stop(replacement.lifecycle.generation);
  pass(
    "replacement returned 200 for a new assertion and 403 for the old one in separate cookie-free contexts",
  );
}

async function cleanup(name, action) {
  try {
    await action();
  } catch (error) {
    fail(name, error);
  }
}
async function checkPort(number) {
  const probe = net.createServer().listen(number, loopback);
  await once(probe, "listening");
  probe.close();
  await once(probe, "close");
}
try {
  await trial();
} catch (error) {
  fail(step, error);
} finally {
  const cleanupStart = performance.now();
  await cleanup("browser exit", async () => {
    await browser?.close();
    assert(!browser?.isConnected());
  });
  await cleanup("connector exit", async () => {
    if (!connector) return;
    connector.kill("SIGTERM");
    const timer = setTimeout(() => connector.kill("SIGKILL"), 5000);
    try {
      assert.equal(await exited, 0);
    } finally {
      clearTimeout(timer);
    }
  });
  await cleanup("app exit", async () => {
    if (!app.listening) return;
    app.close();
    app.closeAllConnections();
    await once(app, "close");
  });
  if (ready) await cleanup("gateway port", () => checkPort(gatewayPort));
  if (port) await cleanup("app port", () => checkPort(port));
  process.chdir(checkout);
  if (installed)
    await cleanup("uninstall", () => {
      execFileSync("./uninstall.sh", { env });
      assert(!lstatSync(bin, { throwIfNoEntry: false }));
      assert(!existsSync(join(home, ".local/share/preview")));
    });
  await cleanup("scratch HOME", () => {
    rmSync(home, { recursive: true });
    assert(!existsSync(home));
  });
  result.cleanupMs = elapsed(cleanupStart);
  if (interrupt.signal.aborted) fail("interrupted", interrupt.signal.reason);
  let baselineDir;
  await cleanup("baseline log", () => {
    const dir = trialLogDirectory(homedir());
    appendFileSync(
      join(dir, "owner-trials.jsonl"),
      JSON.stringify(result) + "\n",
      {
        mode: 0o600,
        flag:
          constants.O_CREAT |
          constants.O_APPEND |
          constants.O_WRONLY |
          constants.O_NOFOLLOW,
      },
    );
    if (baseline) baselineDir = dir;
  });
  finishTrial(result, baselineDir);
}
