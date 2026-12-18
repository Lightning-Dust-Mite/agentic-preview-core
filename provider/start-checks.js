import { acquire } from "./lease.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

test(
  "owner startup requires private setup, verified bytes and live child readiness",
  { timeout: 70000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "p-"));
    const root = join(home, ".preview-local");
    const provider = join(root, "cloudflare");
    mkdirSync(provider, { recursive: true, mode: 0o700 });
    // Leave the fixed gateway and readiness ports available to the connector.
    async function fixtureListener() {
      for (let attempt = 0; attempt < 5; attempt++) {
        const server = http.createServer().listen(0, "127.0.0.1");
        await once(server, "listening");
        if (![48971, 48972].includes(server.address().port)) return server;
        await new Promise((resolve) => server.close(resolve));
      }
      throw Error("Could not allocate a fixture port");
    }
    const app = await fixtureListener();
    let child;
    t.after(async () => {
      if (child?.exitCode === null && !child.signalCode) {
        const ended = once(child, "exit");
        child.kill();
        await ended;
      }
      app.close();
      rmSync(home, { recursive: true, force: true });
    });
    const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
    const opts = { env: { HOME: home, PATH: "/bin:/usr/bin:/usr/sbin" } };
    const token = randomBytes(48).toString("base64");
    const write = (path, content) =>
      writeFileSync(path, content, { mode: 0o600 });
    const json = (path, content) => write(path, JSON.stringify(content));
    const credential = join(provider, "tunnel.token");
    write(credential, token);
    const tag = randomUUID();
    const host = "workshop.example.invalid";
    const state = {
      accountId: "a".repeat(32),
      zoneId: "b".repeat(32),
      device: "desktop",
      tag,
      resources: [
        ["tunnel", "preview-desktop"],
        ["policy", tag + "-workshop"],
        ["app", tag + "-workshop"],
        ["dns", host],
      ].map(([type, name]) => ({ type, name, id: randomUUID() })),
    };
    const journal = join(provider, "journal.json");
    json(journal, state);
    const connector = join(provider, "connector.json");
    const config = {
      team: "test",
      services: [
        {
          name: "workshop",
          host,
          root: process.cwd(),
          aud: "a".repeat(64),
          reviewers: ["owner@example.test"],
          pid: process.pid,
          port: app.address().port,
          seconds: 60,
        },
      ],
    };
    json(connector, config);
    // Intercept the fixture binary read and retain only the CLI’s own fork handle.
    // The monitor copies, executes, verifies and stops a real isolated child.
    const binary = "/usr/bin/cloudflared";
    const preload = join(home, "fixture.mjs");
    const marker = join(home, "mode");
    const started = join(home, "started");
    const draining = join(home, "draining");
    const released = join(home, "released");
    const script = `#!${process.execPath}
const fs=require("node:fs");
const token=fs.readFileSync(process.argv[process.argv.indexOf("--token-file")+1],"utf8");
if(token!==fs.readFileSync(${JSON.stringify(credential)},"utf8") || JSON.stringify([process.env,process.argv]).includes(token))process.exit(1);
const mode = () => fs.readFileSync(${JSON.stringify(marker)},"utf8");
fs.writeFileSync(${JSON.stringify(started)},process.cwd());
process.on("SIGTERM",()=>{
 if(mode()==="stubborn")return;
 if(mode()!=="linger")process.exit(0);
 fs.writeFileSync(${JSON.stringify(draining)},"stopping");
 setInterval(()=>{if(fs.existsSync(${JSON.stringify(released)}))process.exit(0)},25);
});
if(mode()==="early")process.exit(1);
setInterval(()=>{if(mode()==="exit")process.exit(0)},50);
require("node:http").createServer((req,res)=>{
  res.writeHead(mode()==="ready"&&req.url==="/ready"?200:503);res.end();
}).listen(48972,"127.0.0.1");
`;
    write(
      preload,
      `import fs from "node:fs"; import {syncBuiltinESMExports} from "node:module";
import cp from "node:child_process";
const original=cp.fork;
cp.fork=(...args)=>{
 const owner=original(...args);
 process.once("SIGUSR2",()=>owner.kill("SIGKILL"));
 return owner;
};
const read=fs.readFileSync;
fs.readFileSync=(path,...args)=>{
 if(path!==${JSON.stringify(binary)})return read(path,...args);
 if(read(${JSON.stringify(marker)},"utf8")==="unreadable")throw Error("private-path");
 return Buffer.from(${JSON.stringify(script)});
};
syncBuiltinESMExports();`,
    );
    const pin = {
      binary,
      sha256: createHash("sha256").update(script).digest("hex"),
    };
    const settings = join(root, "transport.json");
    const unlocked = () => acquire(provider)();
    const args = ["--import", preload, cli, "start"];
    const run = (...args) => promisify(execFile)(process.execPath, args, opts);
    const denied = async (...extra) => {
      await assert.rejects(
        run(...args, ...extra),
        (e) =>
          e.code === 1 &&
          !e.stdout.includes(token) &&
          !e.stderr.includes(token) &&
          !e.stdout.includes("ready"),
      );
      unlocked();
    };
    write(marker, "early");
    const transportDenied = async (reason, hint) => {
      await assert.rejects(run(...args), (e) => {
        assert.equal(e.code, 1);
        const failure = JSON.parse(e.stdout);
        assert.equal(failure.error, "START_FAILED");
        assert.equal(failure.reason, reason);
        assert.match(failure.check, hint);
        assert.match(failure.check, /provider\/README\.md/);
        for (const value of [token, home, pin.sha256, "private-path"])
          assert.ok(!(e.stdout + e.stderr).includes(value));
        return true;
      });
      unlocked();
      assert.equal(existsSync(started), false);
    };
    await transportDenied("TRANSPORT_MISSING", /transport\.json/);
    write(settings, '{"private-path":');
    await transportDenied("TRANSPORT_INVALID", /JSON/);
    json(settings, { ...pin, extra: true });
    await transportDenied("TRANSPORT_INVALID", /sha256/);
    json(settings, { ...pin, binary: "/private-path" });
    await transportDenied("TRANSPORT_INVALID", /binary/);
    json(settings, pin);
    chmodSync(settings, 0o644);
    await transportDenied("TRANSPORT_PRIVATE_REQUIRED", /0600/);
    chmodSync(settings, 0o600);
    write(marker, "unreadable");
    await transportDenied("BINARY_UNREADABLE", /installed/);
    write(marker, "early");
    json(settings, { ...pin, sha256: "0".repeat(64) });
    await transportDenied("BINARY_MISMATCH", /independently/);
    json(settings, pin);
    await denied("override");
    chmodSync(credential, 0o644);
    await denied();
    chmodSync(credential, 0o600);
    unlinkSync(credential);
    symlinkSync(settings, credential);
    await denied();
    unlinkSync(credential);
    write(credential, token);
    json(journal, { ...state, resources: state.resources.slice(0, -1) });
    await denied();
    json(journal, state);
    assert.equal(existsSync(started), false);
    // Only the owner can refresh a restarted app. A stale PID must stop
    // startup before the tunnel launches, without rewriting the service.
    const unavailable = async (indexes) => {
      await assert.rejects(run(...args), (error) => {
        const failure = JSON.parse(error.stdout);
        assert.equal(failure.error, "START_FAILED");
        assert.deepEqual(failure.unavailableIndexes, indexes);
        assert.ok(
          failure.check.includes(
            indexes.map((i) => `services[${i}]`).join(", "),
          ),
        );
        assert.match(failure.check, /cloudflare\/connector\.json/);
        assert.match(failure.check, /provider\/README\.md/);
        for (const value of [
          token,
          home,
          "workshop",
          "example.test",
          "2147483647",
        ])
          assert.ok(!(error.stdout + error.stderr).includes(value));
        return error.code === 1;
      });
      unlocked();
      assert.equal(existsSync(started), false);
      assert.ok(app.listening);
    };
    const [live] = config.services;
    const stale = async (name, digit) => {
      const listener = await fixtureListener();
      t.after(() => listener.close());
      return {
        ...live,
        name,
        host: name + ".example.invalid",
        aud: digit.repeat(64),
        port: listener.address().port,
        pid: 2147483647,
      };
    };
    const services = [
      await stale("first", "b"),
      live,
      await stale("last", "c"),
    ];
    const resources = [
      state.resources[0],
      ...services.flatMap(({ name }) =>
        ["policy", "app"].map((type) => ({
          type,
          name: tag + "-" + name,
          id: randomUUID(),
        })),
      ),
      ...services.map(({ host }) => ({
        type: "dns",
        name: host,
        id: randomUUID(),
      })),
    ];
    json(journal, { ...state, resources });
    json(connector, { ...config, services });
    await unavailable([0, 2]);
    assert.deepEqual(
      JSON.parse(readFileSync(connector, "utf8")).services,
      services,
    );
    json(journal, state);
    config.services[0].pid = 2147483647;
    json(connector, config);
    await unavailable([0]);
    assert.deepEqual(JSON.parse(readFileSync(connector, "utf8")), config);
    config.services[0].pid = process.pid;
    json(connector, config);
    await denied();
    assert.ok(existsSync(started));
    unlinkSync(started);
    mkdirSync(join(provider, "setup.lock"));
    assert.throws(() => acquire(provider), /SETUP_BUSY/);
    rmSync(join(provider, "setup.lock"), { recursive: true });
    for (const mode of [
      "exit",
      "offline",
      "orphan",
      "supervisor",
      "stubborn",
      "shutdown",
    ]) {
      write(marker, "connecting");
      child = spawn(process.execPath, args, opts);
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d));
      const ended = once(child, "close");
      const ready = once(child.stdout, "data");
      for (let i = 0; i < 100 && !existsSync(started); i++) await delay(50);
      assert.ok(existsSync(started));
      const publish = () => run(cli, "publish", "workshop");
      await assert.rejects(publish(), (e) => e.stdout.includes("UNAVAILABLE"));
      write(marker, "ready");
      const [line] = await Promise.race([ready, ended]);
      assert.deepEqual(JSON.parse(String(line)), {
        connector: "ready",
        services: ["workshop"],
        tunnel: "connected",
        remoteHealth: "unverified",
      });
      assert.throws(() => acquire(provider), /SETUP_BUSY/);
      assert.equal(
        JSON.parse((await run(cli, "get", "workshop")).stdout).state,
        "stopped",
      );
      assert.equal(JSON.parse((await publish()).stdout).state, "published");
      const direct = http.get("http://127.0.0.1:48971/", { headers: { host } });
      const [response] = await once(direct, "response");
      response.resume();
      assert.equal(response.statusCode, 403);
      if (mode === "orphan") {
        write(marker, "linger");
        child.kill("SIGKILL");
      } else if (mode === "supervisor") child.kill("SIGUSR2");
      else if (mode === "stubborn") {
        write(marker, "stubborn");
        child.kill("SIGTERM");
      } else if (mode === "shutdown") child.kill("SIGTERM");
      else write(marker, mode);
      const [code] = await ended;
      assert.equal(
        code,
        mode === "orphan" ? null : mode === "shutdown" ? 0 : 1,
      );
      assert.ok(!stderr.includes(token));
      if (mode === "supervisor" || mode === "stubborn")
        assert.match(stderr, /TUNNEL_EXIT_UNCONFIRMED/);
      if (mode === "orphan" || mode === "supervisor") {
        if (mode === "orphan") {
          for (let i = 0; i < 80 && !existsSync(draining); i++) await delay(25);
          assert.ok(existsSync(draining));
        }
        // A replacement process cannot bind the origin during shutdown.
        const intruder = http.createServer();
        try {
          intruder.listen(48971, "127.0.0.1");
          await assert.rejects(once(intruder, "listening"), {
            code: "EADDRINUSE",
          });
        } finally {
          intruder.close();
          if (mode === "supervisor") write(marker, "exit");
          else write(released, "done");
        }
        // Wait for both the transport and inherited listener to close.
        for (const port of [48972, 48971]) {
          let free = false;
          for (let i = 0; i < 100 && !free; i++) {
            const probe = http.createServer();
            try {
              probe.listen(port, "127.0.0.1");
              await once(probe, "listening");
              free = true;
            } catch (e) {
              assert.equal(e.code, "EADDRINUSE");
              await delay(25);
            } finally {
              probe.close();
            }
          }
          assert.ok(free);
        }
        assert.equal(existsSync(readFileSync(started, "utf8")), false);
      }
      unlocked();
      assert.ok(app.listening);
      await assert.rejects(publish(), (e) =>
        e.stdout.includes("NO_CONNECTOR_FOR_WORKTREE"),
      );
      unlinkSync(started);
    }
  },
);
