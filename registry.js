import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  realpathSync,
  readlinkSync,
  lstatSync,
  statSync,
  openSync,
  closeSync,
  constants,
  fstatSync,
  readFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { z } from "zod";
const exec = promisify(execFile);
import { snapshot } from "./snapshot.js";
const loopback = "127.0.0.1";
export const id = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
export const domain = z
  .string()
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/)
  .max(253);
const starts = z.strictObject({
  perMinute: z.int().min(1).max(60000),
  burst: z.int().min(1).max(1024),
});
const base = z.strictObject({
  name: id,
  host: domain,
  aud: z.string().regex(/^[a-f0-9]{64}$/),
  reviewers: z.array(z.email()).min(1),
  root: z.string().startsWith("/"),
  seconds: z.int().min(1).max(86400),
  requestLimits: z
    .strictObject({
      concurrency: z.int().min(1).max(32),
      perReviewer: z.int().min(1).max(32).optional(),
      webSockets: z.int().min(1).max(32).optional(),
      reviewerWebSockets: z.int().min(1).max(32).optional(),
      ...starts.shape,
      reviewerStarts: starts.optional(),
      outputBytes: z.int().positive().optional(),
      reviewerOutputBytes: z.int().positive().optional(),
    })
    .refine(
      (limits) =>
        (limits.reviewerOutputBytes === undefined ||
          (limits.outputBytes !== undefined &&
            limits.reviewerOutputBytes <= limits.outputBytes)) &&
        (!limits.reviewerStarts ||
          (limits.reviewerStarts.perMinute <= limits.perMinute &&
            limits.reviewerStarts.burst <= limits.burst)) &&
        (limits.perReviewer === undefined ||
          limits.perReviewer <= limits.concurrency) &&
        (limits.reviewerWebSockets === undefined ||
          (limits.webSockets !== undefined &&
            limits.reviewerWebSockets <= limits.webSockets &&
            limits.reviewerWebSockets <=
              (limits.perReviewer ?? limits.concurrency))) &&
        (limits.webSockets === undefined ||
          limits.webSockets <= limits.concurrency),
    )
    .optional(),
});
export const config = z
  .strictObject({
    team: id,
    listen: z
      .int()
      .min(1024)
      .max(65535)
      .refine((port) => port !== 48972)
      .default(48971),
    services: z
      .array(
        z.union([
          base.extend({
            port: z
              .int()
              .min(1024)
              .max(65535)
              .refine((p) => p !== 48971 && p !== 48972),
            pid: z.int().positive(),
            websocketPath: z
              .string()
              .regex(/^\/[a-zA-Z0-9_/-]{0,128}$/)
              .refine((x) => !x.includes("//"))
              .optional(),
          }),
          base.extend({
            revision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
            folder: id,
          }),
        ]),
      )
      .min(1),
  })
  .refine(({ services, listen }) => services.every((s) => s.port !== listen))
  .refine(({ services }) =>
    services.every(
      (s) => s.requestLimits?.webSockets === undefined || !!s.websocketPath,
    ),
  )
  .refine(({ services: s }) =>
    ["host", "aud", "port", "name"].every((k) => {
      const assigned = s.map((x) => x[k]).filter((x) => x !== undefined);
      return new Set(assigned).size === assigned.length;
    }),
  );
// Self-hosted only. HTTP and upgrade handlers consume a start immediately
// before reserving their shared connection slot, without yielding. One
// request costs 60,000 units, so a rate of N/minute earns N units per ms.
const buckets = new WeakMap();
// Count only peers that still occupy a slot on this route. Its connection
// set is bounded at 32 and already handles disconnects and revocation.
const upgrades = new WeakSet();
const reviewers = new WeakMap();

function refill(map, key, { burst, perMinute }, now) {
  const capacity = burst * 60000;
  let bucket = map.get(key);
  if (!bucket) {
    bucket = { at: now, units: capacity };
    map.set(key, bucket);
  }
  const elapsed = Math.max(0, now - bucket.at);
  bucket.at += elapsed;
  bucket.units = Math.min(capacity, bucket.units + elapsed * perMinute);
  return bucket;
}
function retrySeconds(bucket, limits) {
  return Math.max(
    0,
    Math.ceil((60000 - bucket.units) / (1000 * limits.perMinute)),
  );
}

export function needsReviewer({ requestLimits: limits }) {
  return !!(
    limits?.perReviewer ||
    limits?.reviewerStarts ||
    limits?.reviewerWebSockets ||
    limits?.reviewerOutputBytes
  );
}

// Keep the authenticated identity local. Only a configured per-reviewer
// ceiling needs a binding. Never infer one from an address or a header.
export async function verifyViewer(verify, token, route) {
  const result = await verify(token, route.service, route.issuedAfter());
  if (!needsReviewer(route.service)) return { until: result };
  if (
    !route.service.reviewers.includes(result?.reviewer) ||
    !Number.isSafeInteger(result.until)
  )
    throw Error("DENIED");
  return result;
}

// A registration keeps its own balance across publication generations.
// Debit app payload at handoff. Never refund bytes on an uncertain close.
const output = new WeakMap();
export function outputMeter(route, reviewer) {
  const limits = route.service.requestLimits;
  if (!limits?.outputBytes) return;
  let account = output.get(route);
  if (!account) {
    account = { left: limits.outputBytes, reviewers: new Map() };
    output.set(route, account);
  }
  const personal = limits.reviewerOutputBytes;
  const remaining = () =>
    personal ? (account.reviewers.get(reviewer) ?? personal) : Infinity;
  const fits = (bytes) =>
    Number.isSafeInteger(bytes) &&
    bytes >= 0 &&
    bytes <= account.left &&
    bytes <= remaining();
  return {
    fits,
    take(bytes) {
      // Other streams may have spent capacity since the headers arrived.
      if (!fits(bytes)) return false;
      account.left -= bytes;
      if (personal) account.reviewers.set(reviewer, remaining() - bytes);
      return true;
    },
  };
}

export function selfHostedRetry(
  route,
  now = performance.now(),
  upgradePeer,
  viewer,
) {
  const limits = route.service.requestLimits;
  if (!limits) return 0;
  const { concurrency, reviewerStarts } = limits;
  if (
    needsReviewer(route.service) &&
    (!viewer?.peer ||
      (upgradePeer && viewer.peer !== upgradePeer) ||
      !viewer.reviewer ||
      route.connections.has(viewer.peer) ||
      !route.service.reviewers.includes(viewer.reviewer))
  )
    return 1;
  const bucket = refill(buckets, route, limits, now);
  let retry = retrySeconds(bucket, limits);
  let personal;
  if (reviewerStarts) {
    // The allowlist bounds this map. Closing or reopening a connection
    // cannot refill it. Both transports spend from the same route.
    bucket.byReviewer ??= new Map();
    personal = refill(bucket.byReviewer, viewer.reviewer, reviewerStarts, now);
    retry = Math.max(retry, retrySeconds(personal, reviewerStarts));
  }
  if (retry) return retry;
  if (route.connections.size >= concurrency) return 1;
  if (limits.perReviewer) {
    let remaining = limits.perReviewer;
    for (const peer of route.connections) {
      if (reviewers.get(peer) === viewer.reviewer && --remaining === 0)
        return 1;
    }
  }
  if (upgradePeer && limits.webSockets !== undefined) {
    let remaining = limits.webSockets;
    let personalSlots = limits.reviewerWebSockets;
    for (const peer of route.connections) {
      if (!upgrades.has(peer)) continue;
      if (--remaining === 0) return 1;
      if (
        personalSlots !== undefined &&
        reviewers.get(peer) === viewer.reviewer &&
        --personalSlots === 0
      )
        return 1;
    }
    upgrades.add(upgradePeer);
  }
  if (limits.perReviewer || (upgradePeer && limits.reviewerWebSockets))
    reviewers.set(viewer.peer, viewer.reviewer);
  // No await between checking both balances and committing admission.
  if (personal) personal.units -= 60000;
  bucket.units -= 60000;
  return 0;
}

export function checkDir(dir) {
  const s = lstatSync(dir);
  if (!s.isDirectory() || s.uid !== process.getuid() || s.mode & 0o077)
    throw Error("PRIVATE_DIRECTORY_REQUIRED");
}
export function privateJSON(path, schema) {
  return schema.parse(JSON.parse(privateText(path)));
}
export function privateText(path) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const st = fstatSync(fd);
    if (
      !st.isFile() ||
      st.size > 1048576 ||
      st.uid !== process.getuid() ||
      st.mode & 0o077
    )
      throw Error("PRIVATE_FILE_REQUIRED");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}
export const directory = join(homedir(), ".preview-local");
export function worktreeScope(root) {
  const path = realpathSync(root);
  const st = statSync(path, { bigint: true });
  return createHash("sha256")
    .update(
      JSON.stringify([
        path,
        String(st.dev),
        String(st.ino),
        String(st.birthtimeNs),
      ]),
    )
    .digest("hex");
}
const socketFile = (digest) => join(directory, digest.slice(0, 24) + ".sock");
export function socketPath(root) {
  return socketFile(worktreeScope(root));
}
// All worktree digests are fixed-width ASCII. Check the full path before
// provisioning, even if the checkout is not available yet. Never truncate it.
export function socketPathError(path = socketFile("0".repeat(64))) {
  if (Buffer.byteLength(path) > (process.platform === "darwin" ? 103 : 107))
    return {
      error: "SOCKET_PATH_TOO_LONG",
      check:
        "Use a shorter private home directory for the owner and connector. Keep existing cleanup records in the original home.",
    };
}
// On Linux some lsof builds close every possible inherited descriptor
// at startup. Bound only the helper, never the application or connector.
// Retain the ordinary command on systems without util-linux or procfs.
function limitHelper() {
  if (process.platform !== "linux") return false;
  try {
    const limit = readFileSync("/proc/self/limits", "utf8").match(
      /^Max open files\s+(\d+)\s+/m,
    );
    return Number(limit?.[1]) > 4096 && statSync("/usr/bin/prlimit").isFile();
  } catch {
    return false;
  }
}
const bounded = limitHelper();
async function run(file, args) {
  if (bounded && file === "lsof") {
    args = ["--nofile=4096:4096", "--", file, ...args];
    file = "/usr/bin/prlimit";
  }
  return (
    await exec(file, args, {
      timeout: 2000,
      env: { PATH: "/usr/bin:/bin:/usr/sbin", LC_ALL: "C" },
    })
  ).stdout.trim();
}
// Apple's /usr/bin/git resolves a developer tool on every invocation.
// Only skip the shim for the selected, root-owned Command Line Tools.
// Never select a Git executable from the service directory or PATH.
const systemGit = "/usr/bin/git";
export async function selectedGit(lookup = run, inspect = lstatSync) {
  const path = "/Library/Developer/CommandLineTools/usr/bin/git";
  try {
    if ((await lookup("/usr/bin/xcrun", ["--find", "git"])) !== path)
      return systemGit;
    let current = "";
    for (const part of path.slice(1).split("/")) {
      current += "/" + part;
      const st = inspect(current);
      if (
        st.uid !== 0 ||
        st.mode & 0o022 ||
        (current === path ? !st.isFile() : !st.isDirectory())
      )
        return systemGit;
    }
    return path;
  } catch {
    return systemGit;
  }
}
async function gitAt(root, timeout, file, ...args) {
  return (
    await exec(file, args, {
      cwd: root,
      timeout,
      env: {
        PATH: "/usr/bin:/bin",
        LC_ALL: "C",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
    })
  ).stdout.trimEnd();
}
export async function currentBranch(root, timeout = 2000) {
  return branchAt(root, timeout, systemGit);
}
async function branchAt(root, timeout, git) {
  if (
    (await gitAt(root, timeout, git, "rev-parse", "--show-toplevel")) !==
      root ||
    /[\x00-\x1f\x7f]/.test(root)
  )
    throw Error("WRONG_WORKTREE");
  const branch = await gitAt(
    root,
    timeout,
    git,
    "symbolic-ref",
    "--short",
    "HEAD",
  );
  if (!/^[A-Za-z0-9_./-]{1,128}$/.test(branch)) throw Error("WRONG_BRANCH");
  return branch;
}
// Re-check the existing binding in one Git process on normal checkouts.
// An unborn branch has no commit to resolve. Preserve the original check.
async function connectedBranch(root, expected, git) {
  const linux = process.platform === "linux";
  if (
    linux &&
    (/[\x00-\x1f\x7f]/.test(root) || !/^[A-Za-z0-9_./-]{1,128}$/.test(expected))
  )
    return null;
  try {
    const result = await gitAt(
      root,
      2000,
      git,
      "rev-parse",
      "--show-toplevel",
      "--symbolic-full-name",
      "HEAD",
      ...(linux ? ["--abbrev-ref=strict", "HEAD"] : []),
    );
    const full = root + "\nrefs/heads/" + expected;
    if (!linux) return result === full ? expected : null;
    // A tag can make the short name ambiguous. Preserve the original
    // symbolic-ref decision whenever the two forms do not both agree.
    if (result === full + "\n" + expected) return expected;
  } catch {}
  return branchAt(root, 2000, git);
}
async function matchesDirectory(pid, root) {
  if (process.platform === "linux") {
    // Compare both the full kernel path and the live directory. A deleted
    // working directory cannot match a replacement at the same path.
    const cwd = "/proc/" + pid + "/cwd";
    if (readlinkSync(cwd) !== root) return false;
    const current = statSync(cwd, { bigint: true });
    const expected = statSync(root, { bigint: true });
    return current.dev === expected.dev && current.ino === expected.ino;
  }
  const owner = await run("lsof", [
    "-a",
    "-p",
    String(pid),
    "-d",
    "cwd",
    "-Fn",
  ]);
  return owner.split("\n").includes("n" + root);
}
// Persist a local digest only. Kernel start ticks reset at boot, and
// distinct PID namespaces can name different listeners with the same PID.
export function linuxGeneration(boot, ns, start) {
  if (
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(boot) ||
    !/^pid:\[[1-9][0-9]*\]$/.test(ns) ||
    !/^[0-9]+$/.test(start)
  )
    throw Error("OWNER_MISMATCH");
  return (
    "linux:" +
    createHash("sha256").update([boot, ns, start].join("/")).digest("hex")
  );
}

export async function identity({ root, port, pid, pairedBranch }) {
  const listener = await run("lsof", [
    "-nP",
    "-iTCP:" + port,
    "-sTCP:LISTEN",
    "-Fpun",
  ]);
  const fields = listener.split("\n").filter((x) => /^[pun]/.test(x));
  if (
    fields.join("\n") !==
      ["p" + pid, "u" + process.getuid(), "n" + loopback + ":" + port].join(
        "\n",
      ) ||
    !(await matchesDirectory(pid, realpathSync(root)))
  )
    throw Error("OWNER_MISMATCH");
  if (
    pairedBranch !== undefined &&
    (await (process.platform === "linux"
      ? connectedBranch(root, pairedBranch, systemGit)
      : currentBranch(root))) !== pairedBranch
  )
    throw Error("WRONG_BRANCH");
  if (process.platform === "linux") {
    // Compare kernel start ticks on every observation. A formatted ps
    // timestamp loses subsecond precision and needs an extra child process.
    if (!Number.isSafeInteger(pid) || pid < 1) throw Error("OWNER_MISMATCH");
    const line = readFileSync("/proc/" + pid + "/stat", "utf8");
    // comm may contain spaces or parentheses. Field 3 follows its last ')'.
    const end = line.lastIndexOf(") ");
    const fields = line.slice(end + 2).split(" ");
    const start = fields[19]; // proc_pid_stat(5), field 22
    if (!line.startsWith(pid + " (") || end < 1 || !/^[RSDTt]$/.test(fields[0]))
      throw Error("OWNER_MISMATCH");
    return linuxGeneration(
      readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
      readlinkSync("/proc/" + pid + "/ns/pid"),
      start,
    );
  }
  return run("ps", ["-p", String(pid), "-o", "lstart="]);
}
const helper = fileURLToPath(new URL("./darwin-owner", import.meta.url));
function installedHelper() {
  if (
    process.platform !== "darwin" ||
    helper !==
      join(realpathSync(homedir()), ".local/share/preview/darwin-owner")
  )
    return false;
  let file;
  try {
    file = lstatSync(helper);
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
  if (!file.isFile() || file.uid !== process.getuid() || file.mode & 0o022)
    throw Error("UNSAFE_HELPER");
  return true;
}
async function processStamp(s, peers = []) {
  const stamp = await run(helper, [
    String(s.pid),
    String(s.port),
    realpathSync(s.root),
    ...peers.map(String),
  ]);
  const parsed = /^(\d+\.\d{6}):([01]*)$/.exec(stamp);
  if (!parsed || parsed[2].length !== peers.length)
    throw Error("OWNER_MISMATCH");
  return {
    started: parsed[1],
    accepted: new Set(peers.filter((_, i) => parsed[2][i] === "1")),
  };
}

export async function register(service, journal) {
  const scope = worktreeScope(service.root);
  function matchesRoot() {
    try {
      return worktreeScope(service.root) === scope;
    } catch {
      return false;
    }
  }
  const render = service.revision ? await snapshot(service) : null;
  // Keep the full listener check at registration, publication and heartbeat.
  const stamp =
    !render && installedHelper() ? (await processStamp(service)).started : null;
  const git =
    stamp && service.pairedBranch !== undefined
      ? await selectedGit()
      : systemGit;
  const generation = render ? null : await identity(service);
  if (stamp && (await processStamp(service)).started !== stamp)
    throw Error("OWNER_MISMATCH");
  if (!matchesRoot()) throw Error("WRONG_WORKTREE");
  const connections = new Set();
  let expiry = 0,
    epoch = 0,
    issuedAfter = 0;
  function restrict(reviewers) {
    service.reviewers = service.reviewers.filter((email) =>
      reviewers.includes(email),
    );
    stop();
  }
  let record,
    storageError,
    checked = 0;
  function stop(reason = "stopped") {
    const pending = record && record.cleanup !== "verified";
    if (pending) {
      try {
        record = journal.requestStop(record, reason);
      } catch (error) {
        storageError = journal.journalError(error);
      }
    }
    epoch++;
    issuedAfter = Math.floor(Date.now() / 1000) + 1;
    expiry = 0;
    for (const socket of connections) socket.destroy();
    connections.clear();
    if (pending) {
      try {
        record = journal.released(record);
        storageError = undefined;
      } catch (error) {
        storageError = journal.journalError(error);
      }
    }
  }
  async function owned(peers) {
    const observed = epoch;
    try {
      if (stamp && peers?.length) {
        const ports = peers.filter(
          (p) => Number.isInteger(p) && p > 0 && p <= 65535,
        );
        const [proof, branch] = await Promise.all([
          processStamp(service, ports),
          service.pairedBranch === undefined
            ? undefined
            : connectedBranch(service.root, service.pairedBranch, git),
        ]);
        if (
          proof.started !== stamp ||
          branch !== service.pairedBranch ||
          !matchesRoot()
        )
          throw Error("OWNER_MISMATCH");
        return proof.accepted;
      }
      if (stamp && (await processStamp(service)).started !== stamp)
        throw Error("OWNER_MISMATCH");

      if ((render || generation === (await identity(service))) && matchesRoot())
        return true;
    } catch {}
    // A delayed failure belongs only to the publication it observed.
    if (observed === epoch) stop("offline");
    return false;
  }
  function refresh() {
    if (!record || record.cleanup === "verified") return;
    try {
      record = journal.observe(
        record,
        Date.now() - Date.parse(record.observedAt) >= 15000,
      );
      checked = Date.now();
      if (record.desired === "stopped" || !expiry) stop();
    } catch (error) {
      stop("interrupted");
      storageError = journal.journalError(error);
    }
  }
  function active() {
    if (!expiry) return false;
    if (record && Date.now() - checked >= 200) refresh();
    if (!expiry) return false;
    if (Date.now() >= expiry) {
      stop("expired");
      return false;
    }
    return true;
  }
  async function action(op) {
    if (!matchesRoot()) return { error: "NOT_AUTHORIZED" };
    refresh();
    if (op === "stop") stop();
    const start = epoch;
    const receipt = record?.generation;
    const ready = await owned();
    refresh();
    if (storageError) return { error: storageError };
    // A replacement may already have stopped. Its receipt still belongs
    // only to that generation, even though there is no active URL.
    if (start !== epoch && (expiry || record?.generation !== receipt))
      return { error: "CANCELLED" };
    if (op === "check") {
      if (
        !ready ||
        !journal ||
        render ||
        start !== epoch ||
        !service.reviewers.length
      )
        return { error: "NOT_AUTHORIZED" };
      try {
        return {
          name: service.name,
          lifecycle: journal.allocate(
            service,
            "local",
            Date.now() + service.seconds * 1000,
          ),
        };
      } catch (error) {
        return { error: journal.journalError(error) };
      }
    }
    if (op === "publish" || op === "update") {
      if (!ready) return { error: "SERVICE_OFFLINE" };
      if (start !== epoch) return { error: "CANCELLED" };
      if (!service.reviewers.length) return { error: "NOT_AUTHORIZED" };
      if (!active()) {
        if (op === "update") return { error: "INACTIVE" };
        if (start !== epoch) return { error: "CANCELLED" };
        const deadline = Date.now() + service.seconds * 1000;
        try {
          record = journal?.allocate(service, "self-hosted", deadline);
        } catch (error) {
          return { error: journal.journalError(error) };
        }
        // Fence observations started between stop and publication, too.
        epoch++;
        expiry = deadline;
      }
    }
    if (op === "share" && !active()) return { error: "INACTIVE" };
    const published = active();
    return {
      name: service.name,
      ...(record ? { lifecycle: record } : {}),
      ...(render
        ? { kind: "git-tree", revision: service.revision }
        : { kind: "live-worktree" }),
      state: !ready ? "offline" : published ? "published" : "stopped",
      ...(published
        ? {
            url: "https://" + service.host,
            expires: new Date(expiry).toISOString(),
            remoteHealth: "unverified",
          }
        : {}),
    };
  }
  return {
    matchesRoot,
    restrict,
    current: () => record,
    epoch: () => epoch,
    issuedAfter: () => issuedAfter,
    render,
    service,
    retryMissingPeers: !!stamp,
    owned,
    active,
    action,
    stop,
    connections,
  };
}
