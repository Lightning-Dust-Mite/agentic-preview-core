import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { checkDir, privateText } from "../registry.js";
import {
  provider,
  requireRule,
  signingKey,
  verifyDelivery,
} from "./provider.js";

const env = {
  PATH: "/usr/bin:/bin",
  HOME: homedir(),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};
function inspect(c) {
  const git = (...args) =>
    execFileSync("/usr/bin/git", args, {
      cwd: c.root,
      env,
      timeout: 3000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trimEnd();
  const host = c.provider + ".com";
  const remote = git(
    "config",
    "--local",
    "--no-includes",
    "--get",
    "remote.origin.url",
  ).replace(/\.git$/, "");
  requireRule(
    [
      "https://" + host + "/",
      "git@" + host + ":",
      "ssh://git@" + host + "/",
    ].some((prefix) => remote === prefix + c.repo),
    "WRONG_ORIGIN",
  );
  requireRule(git("rev-parse", "--show-toplevel") === c.root, "WRONG_WORKTREE");
  return {
    branch: git("symbolic-ref", "--quiet", "--short", "HEAD"),
    head: git("rev-parse", "--verify", "HEAD"),
  };
}

function preview(c, operation) {
  const args = [
    fileURLToPath(new URL("../cli.js", import.meta.url)),
    operation,
    c.name,
  ];
  const p = JSON.parse(
    execFileSync(process.execPath, args, {
      cwd: c.root,
      env,
      timeout: 12000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }),
  );
  requireRule(
    p.name === c.name && !p.error && (!p.url || p.url === c.url),
    "WRONG_SERVICE",
  );
  return p;
}

export async function reconcile(c, api, local = preview, checkout = inspect) {
  const { closed, head } = await api.read();
  const result = {
    provider: c.provider,
    number: c.number,
    head,
    service: c.name,
  };
  const service = local(c, "get");
  const suspend = () => {
    const suspended = local(c, "suspend");
    requireRule(
      !suspended.url && suspended.state === "suspended",
      "SUSPEND_FAILED",
    );
  };
  let message;
  if (closed) {
    suspend();
    result.state = "closed";
    message = "Private preview suspended after review closure.";
  } else {
    let tree;
    try {
      tree = checkout(c);
    } catch {
      suspend();
      throw Error("WRONG_WORKTREE");
    }
    const formal = service.kind === "git-tree";
    const current =
      tree.branch === c.branch &&
      (formal ? service.revision === head : service.kind === "live-worktree");
    const expires = Date.parse(service.expires);
    if (!current) {
      suspend();
      result.state = "stale";
      message =
        "Preview suspended. The revision or worktree no longer matches.";
    } else if (
      service.state !== "published" ||
      service.url !== c.url ||
      !(expires > Date.now())
    ) {
      result.state = "unavailable";
      message = "Private preview unavailable.";
    } else {
      result.state = service.kind;
      const description = formal
        ? "Committed static snapshot at " + head
        : "Mutable worktree (local HEAD " +
          tree.head +
          "). May include uncommitted changes. Ineligible for revision approval.";
      message =
        description +
        "\n\n[Private preview](" +
        c.url +
        ") · Remote health unverified · expires " +
        new Date(expires).toISOString();
    }
    message +=
      "\n\nReview head " +
      head +
      ". Recheck the head before accepting. Prior approvals do not transfer.";
  }
  return { ...result, comment: await api.upsert(message) };
}

// Serialize each local installation. A lost response is retried by listing
// existing comments and rereading provider state before another mutation.
export async function transaction(db, c, digest, run) {
  const request = JSON.stringify([c.provider, c.projectId, c.number]);
  const service = JSON.stringify([c.root, c.name]);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS bindings(review TEXT PRIMARY KEY,service TEXT UNIQUE,url TEXT UNIQUE); CREATE TABLE IF NOT EXISTS deliveries(hash TEXT PRIMARY KEY)",
    );
    db.prepare("INSERT OR IGNORE INTO bindings VALUES(?,?,?)").run(
      request,
      service,
      c.url,
    );
    requireRule(
      db
        .prepare(
          "SELECT 1 FROM bindings WHERE review=? AND service=? AND url=?",
        )
        .get(request, service, c.url),
      "BINDING_CONFLICT",
    );
    if (digest)
      requireRule(
        db.prepare("INSERT OR IGNORE INTO deliveries VALUES(?)").run(digest)
          .changes === 1,
        "REPLAY",
      );
    const output = await run();
    db.exec("COMMIT");
    return output;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Each listener has one immutable owner binding. A trusted local forwarder
// supplies raw bytes only. Never return provider data or error text over HTTP.
export async function listen(c, deliver) {
  signingKey(c);
  let busy = false;
  const server = createServer(
    {
      maxHeaderSize: 16384,
      headersTimeout: 5000,
      requestTimeout: 10000,
      connectionsCheckingInterval: 1000,
    },
    async (req, res) => {
      const reply = (status) => {
        if (res.destroyed || res.headersSent) return;
        if (status === 503) res.setHeader("Retry-After", "5");
        res.writeHead(status, {
          Connection: "close",
          "Cache-Control": "no-store",
          "Content-Length": 0,
        });
        res.end();
      };
      const h = req.headers;
      if (
        req.method !== "POST" ||
        req.url !== "/hook" ||
        req.socket.remoteAddress !== "127.0.0.1" ||
        h.host !== "127.0.0.1:" + req.socket.localPort ||
        Object.values(req.headersDistinct).some(
          (values) => values.length !== 1,
        ) ||
        ["origin", "upgrade", "transfer-encoding", "content-encoding"].some(
          (key) => key in h,
        ) ||
        !/^application\/json(?:;\s*charset=utf-8)?$/i.test(
          h["content-type"] ?? "",
        )
      )
        return reply(400);
      const length = Number(h["content-length"]);
      if (!(length > 0)) return reply(411);
      if (length > 2 ** 20) return reply(413);
      let digest;
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        digest = verifyDelivery(c, h, Buffer.concat(chunks));
      } catch {
        return reply(403);
      }
      if (busy) return reply(503);
      busy = true;
      try {
        await deliver(digest);
        reply(204);
      } catch (error) {
        reply(error?.message === "REPLAY" ? 204 : 503);
      } finally {
        busy = false;
      }
    },
  );
  server.maxHeadersCount = 0; // Keep every header within the byte limit to detect duplicates.
  server.maxConnections = 8;
  server.maxRequestsPerSocket = 1;
  server.on("checkContinue", (_, res) =>
    res.writeHead(417, { Connection: "close" }).end(),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

async function main() {
  process.umask(0o077);
  const [path, mode = "sync", ...extra] = process.argv.slice(2);
  requireRule(["sync", "hook", "listen"].includes(mode) && extra.length === 0);
  const dir = join(homedir(), ".preview-local");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkDir(dir);
  requireRule(
    dirname(realpathSync(path)) === realpathSync(dir),
    "PRIVATE_FILE_REQUIRED",
  );
  const c = JSON.parse(privateText(path));
  requireRule(realpathSync(c.root) === c.root);
  const api = provider(c);
  const deliver = async (digest) => {
    const db = new DatabaseSync(join(dir, "reviews.sqlite"));
    try {
      return await transaction(db, c, digest, () => reconcile(c, api));
    } finally {
      db.close();
    }
  };
  if (mode === "listen") {
    const server = await listen(c, deliver);
    return { url: "http://127.0.0.1:" + server.address().port + "/hook" };
  }
  let digest;
  if (mode === "hook") {
    let length = 0;
    const chunks = [];
    for await (const chunk of process.stdin) {
      length += chunk.length;
      requireRule(length <= 2 ** 21, "EVENT_TOO_LARGE");
      chunks.push(chunk);
    }
    const event = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    digest = verifyDelivery(
      c,
      event.headers,
      Buffer.from(event.base64, "base64"),
    );
  }
  return deliver(digest);
}
if (import.meta.main) {
  try {
    console.log(JSON.stringify(await main()));
  } catch (error) {
    const reason = /^[A-Z_0-9]{3,48}$/.test(error.message)
      ? error.message
      : "SYNC_FAILED";
    console.log(JSON.stringify({ error: reason }));
    process.exitCode = 1;
  }
}
