import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, statSync, readFileSync } from "node:fs";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { monitor, transport } from "./transport.js";

test("only designated binary locations are accepted", () => {
  assert.equal(
    transport.safeParse({ binary: "/tmp/cloudflared", sha256: "a".repeat(64) })
      .success,
    false,
  );
  assert.equal(
    transport.safeParse({ binary: "/usr/bin/cloudflared", sha256: "" }).success,
    false,
  );
});

test(
  "loopback readiness belongs to launched child, startup token stays out of arguments and environment",
  { timeout: 30000 },
  async (t) => {
    const secret = randomBytes(48).toString("base64");
    let child, token, root;
    const verified = randomBytes(64);
    const connection = await monitor(
      verified,
      secret,
      () => false,
      (binary, args, options) => {
        root = options.cwd;
        assert.equal(statSync(root).mode & 0o777, 0o700);
        assert.equal(binary, root + "/cloudflared");
        assert.equal(statSync(binary).mode & 0o777, 0o500);
        assert.deepEqual(readFileSync(binary), verified);
        token = args[args.indexOf("--token-file") + 1];
        assert.equal(statSync(token).mode & 0o777, 0o600);
        assert.equal(readFileSync(token, "utf8"), secret);
        assert.equal(
          JSON.stringify([args, options.env]).includes(secret),
          false,
        );
        assert.deepEqual(Object.keys(options.env).sort(), ["HOME", "PATH"]);
        child = spawn(
          process.execPath,
          [
            "-e",
            "require('http').createServer((req,res)=>{res.writeHead(req.url==='/ready'?200:404);res.end()}).listen(48972,'127.0.0.1')",
          ],
          options,
        );
        return child;
      },
    );
    t.after(() => connection.stop());
    assert.equal(existsSync(token), false);
    assert.equal(await connection.ready(), true);
    const done = once(child, "exit");
    await connection.stop();
    assert.ok(child.signalCode || child.exitCode !== null);
    await done;
    assert.equal(await connection.ready(), false);
    assert.equal(existsSync(root), false);
  },
);
