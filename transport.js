import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { identity } from "./registry.js";
import { z } from "zod";

// Owner-only choice. Neither an agent operation nor an API response can supply a command.
export const transport = z.strictObject({
  binary: z.enum([
    "/usr/local/bin/cloudflared",
    "/opt/homebrew/bin/cloudflared",
    "/usr/bin/cloudflared",
  ]),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export function verifiedBinary(cfg) {
  const { binary, sha256 } = transport.parse(cfg);
  const executable = readFileSync(binary);
  if (createHash("sha256").update(executable).digest("hex") !== sha256)
    throw Error("BINARY_MISMATCH");
  return executable;
}
export const tunnelToken = z.string().regex(/^[A-Za-z0-9+/=_-]{32,4096}$/);
export async function startTunnel(
  cfg,
  publication,
  lease,
  call,
  server,
  cancelled = () => false,
  witness,
) {
  const executable = verifiedBinary(cfg);
  const grant = await call("tunnel", { id: publication.id, lease });
  if (
    grant.id !== publication.id ||
    grant.host !== publication.host ||
    !z.uuid().safeParse(grant.tunnelId).success ||
    !tunnelToken.safeParse(grant.token).success
  )
    throw Error("TUNNEL_DENIED");
  if (cancelled()) throw Error("CANCELLED");
  return supervise(server, executable, grant.token, cancelled, witness);
}
export async function monitor(
  executable,
  credential,
  cancelled,
  launch,
  root = mkdtempSync(join(tmpdir(), "preview-tunnel-")),
) {
  const token = join(root, "token");
  const config = join(root, "config.yml");
  let child,
    closed = false;
  let shutdown;
  const exited = Promise.withResolvers();
  function stop() {
    if (closed) return shutdown;
    closed = true;
    exited.resolve();
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      shutdown = new Promise((resolve) => {
        const timeout = setTimeout(() => {
          console.error("TUNNEL_EXIT_UNCONFIRMED");
          process.exitCode = 1;
          // Only this child handle is ours. Never signal a PID from a file.
          child.kill("SIGKILL");
        }, 5000);
        child.once("exit", () => {
          clearTimeout(timeout);
          resolve();
        });
      });
      child.kill("SIGTERM");
    }
    rmSync(root, { recursive: true, force: true });
    return shutdown;
  }
  try {
    // Execute the exact bytes verified before the network round trip.
    const binary = join(root, "cloudflared");
    writeFileSync(binary, executable, { mode: 0o500, flag: "wx" });
    writeFileSync(token, credential, { mode: 0o600, flag: "wx" });
    writeFileSync(config, "{}\n", { mode: 0o600, flag: "wx" });
    child = launch(
      binary,
      [
        "tunnel",
        "--config",
        config,
        "--no-autoupdate",
        "--management-diagnostics=false",
        "--metrics",
        "127.0.0.1:48972",
        "run",
        "--token-file",
        token,
      ],
      {
        cwd: root,
        env: { HOME: root, PATH: "/usr/bin:/bin" },
        stdio: "ignore",
      },
    );
    child.once("error", stop);
    child.once("exit", stop);
    async function ready() {
      if (closed || !child.pid) return false;
      try {
        await identity({ root, pid: child.pid, port: 48972 });
        const r = await fetch("http://127.0.0.1:48972/ready", {
          redirect: "error",
          signal: AbortSignal.timeout(1200),
        });
        await r.body?.cancel();
        return !closed && r.status === 200;
      } catch {
        return false;
      }
    }
    const deadline = Date.now() + 25000;
    while (!closed && !cancelled() && Date.now() < deadline) {
      if (await ready()) {
        unlinkSync(token);
        return { ready, stop, exited: exited.promise };
      }
      await sleep(400);
    }
    throw Error("TUNNEL_OFFLINE");
  } catch (e) {
    await stop();
    throw e;
  }
}

// Duplicate the live gateway listener in the owner process. Passing an FD
// reserves the port on connector loss without another accept loop. Node 24
// on supported POSIX hosts exposes the descriptor on the server handle.
// Missing support must fail before a tunnel or credential is sent.
export async function supervise(
  server,
  executable,
  credential,
  cancelled,
  witness,
) {
  const fd = server._handle?.fd;
  if (!server.listening || !Number.isInteger(fd) || fd < 3 || cancelled())
    throw Error("NO_GATEWAY");
  const root = mkdtempSync(join(tmpdir(), "preview-tunnel-"));
  let owner;
  try {
    owner = fork(new URL("./tunnel-owner.js", import.meta.url), [], {
      env: { PATH: "/usr/bin:/bin", ...(witness ? { HOME: homedir() } : {}) },
      execArgv: [],
      serialization: "advanced",
      stdio: ["ignore", "ignore", "ignore", "ipc", fd],
    });
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  let pending = Promise.withResolvers(),
    closing = false;
  const started = pending.promise;
  const ended = Promise.withResolvers();
  function stop() {
    if (!closing) {
      closing = true;
      if (owner.connected) owner.disconnect();
    }
    return ended.promise;
  }
  owner.on("error", stop);
  let settled = false;
  function gone(code, signal) {
    if (settled) return;
    settled = true;
    let confirmed = !signal && code === 0;
    if (!confirmed) {
      console.error("TUNNEL_EXIT_UNCONFIRMED");
      process.exitCode = 1;
    }
    // The owner normally removed this directory. On a crash the parent
    // must also clear any credential left before readiness.
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      confirmed = false;
      console.error("TUNNEL_CLEANUP_FAILED");
      process.exitCode = 1;
    }
    closing = true;
    pending?.resolve(false);
    ended.resolve(confirmed);
  }
  owner.once("exit", gone);
  owner.once("close", gone);
  owner.on("message", (value) => {
    pending?.resolve(value === true && !closing);
    pending = null;
  });
  function send(message) {
    if (!owner.connected) return stop();
    owner.send(message, (error) => {
      if (error) stop();
    });
  }
  function ready() {
    if (closing || !owner.connected) return Promise.resolve(false);
    if (!pending) {
      pending = Promise.withResolvers();
      send("ready");
    }
    return pending.promise;
  }
  const poll = setInterval(() => {
    if (cancelled()) stop();
  }, 100);
  try {
    send({ executable, credential, root, witness });
    if (!(await started) || cancelled()) throw Error("TUNNEL_OFFLINE");
    return { ready, stop, exited: ended.promise };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    clearInterval(poll);
  }
}
