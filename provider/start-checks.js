import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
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
  { timeout: 45000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "p-"));
    const root = join(home, ".preview-local");
    const provider = join(root, "cloudflare");
    mkdirSync(provider, { recursive: true, mode: 0o700 });
    const app = http.createServer().listen(0, "127.0.0.1");
    await once(app, "listening");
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
    json(join(provider, "connector.json"), {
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
    });
    // Intercept only the pinned binary read in the disposable CLI process.
    // The monitor copies, executes, verifies and stops a real isolated child.
    const binary = "/usr/bin/cloudflared";
    const preload = join(home, "fixture.mjs");
    const marker = join(home, "mode");
    const started = join(home, "started");
    const script = `#!${process.execPath}
const fs=require("node:fs");
const token=fs.readFileSync(process.argv[process.argv.indexOf("--token-file")+1],"utf8");
if(token!==fs.readFileSync(${JSON.stringify(credential)},"utf8") || JSON.stringify([process.env,process.argv]).includes(token))process.exit(1);
const mode = () => fs.readFileSync(${JSON.stringify(marker)},"utf8");
fs.writeFileSync(${JSON.stringify(started)},"started");
if(mode()==="early")process.exit(1);
setInterval(()=>{if(mode()==="exit")process.exit(0)},50);
require("node:http").createServer((req,res)=>{
  res.writeHead(mode()==="ready"&&req.url==="/ready"?200:503);res.end();
}).listen(48972,"127.0.0.1");
`;
    write(
      preload,
      `import fs from "node:fs"; import {syncBuiltinESMExports} from "node:module";
const read=fs.readFileSync;
fs.readFileSync=(path,...args)=>path===${JSON.stringify(binary)}?Buffer.from(${JSON.stringify(script)}):read(path,...args);
syncBuiltinESMExports();`,
    );
    const pin = {
      binary,
      sha256: createHash("sha256").update(script).digest("hex"),
    };
    const settings = join(root, "transport.json");
    const lock = join(provider, "setup.lock");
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
      assert.equal(existsSync(lock), false);
    };
    write(marker, "early");
    json(settings, { ...pin, sha256: "0".repeat(64) });
    await denied();
    json(settings, { ...pin, extra: true });
    await denied();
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
    await denied();
    assert.ok(existsSync(started));
    unlinkSync(started);
    for (const mode of ["exit", "offline", "shutdown"]) {
      write(marker, "connecting");
      child = spawn(process.execPath, args, opts);
      const ended = once(child, "exit");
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
      assert.ok(existsSync(lock));
      assert.equal(JSON.parse((await publish()).stdout).state, "published");
      const direct = http.get("http://127.0.0.1:48971/", { headers: { host } });
      const [response] = await once(direct, "response");
      response.resume();
      assert.equal(response.statusCode, 403);
      if (mode === "shutdown") child.kill("SIGTERM");
      else write(marker, mode);
      const [code] = await ended;
      assert.equal(code, mode === "shutdown" ? 0 : 1);
      assert.equal(existsSync(lock), false);
      assert.ok(app.listening);
      await assert.rejects(publish(), (e) =>
        e.stdout.includes("NO_CONNECTOR_FOR_WORKTREE"),
      );
      unlinkSync(started);
    }
  },
);
