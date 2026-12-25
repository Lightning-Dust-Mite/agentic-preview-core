import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { checkDir, privateText } from "../registry.js";
import {
  reviewJob,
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
    ...(operation === "suspend" ? [c.id, c.generation] : []),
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

// Provider adapters pin github.com and gitlab.com. Only this owner-supplied
// tuple crosses into the lifecycle journal. Never pass API tokens or hooks.
function scope(c) {
  const { root, name, url, id, generation, provider, projectId, number, head } =
    c;
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
  requireRule(
    uuid.test(id) && uuid.test(generation) && /^[0-9a-f]{40}$/.test(head),
    "PUBLICATION_REQUIRED",
  );
  return {
    root,
    name,
    url,
    id,
    generation,
    provider,
    projectId: String(projectId),
    botId: c.botId,
    number,
    head,
  };
}

export async function reconcile(
  c,
  api,
  local = preview,
  checkout = inspect,
  journal,
  bind = false,
) {
  const key = scope(c);
  journal ??= await import("../lifecycle.js");
  // Hooks never create a binding. They only trigger a fresh provider read.
  const { closed, head } = await api.read();
  const inspectBound = () => journal.inspectReview(key);
  let service, tree;
  if (!closed && head === key.head) {
    try {
      service = local(c, "get");
    } catch {}
    // A restarted connector may report an inactive service without a lease.
    // Only the journal can establish the old generation's cleanup outcome.
    if (service && !service.lifecycle && service.state !== "published")
      service = undefined;
    if (service) {
      requireRule(
        service.lifecycle?.id === key.id &&
          service.lifecycle.generation === key.generation,
        "STALE_GENERATION",
      );
      try {
        tree = checkout(c);
      } catch {}
    }
  }
  const formal = service?.kind === "git-tree";
  const matches =
    tree &&
    tree.branch === c.branch &&
    (formal ? service.revision === head : service.kind === "live-worktree");
  const expires = Date.parse(service?.expires);
  const published =
    matches &&
    service.state === "published" &&
    service.url === key.url &&
    expires > Date.now();
  if (bind) {
    requireRule(
      !closed && head === key.head && published,
      "PUBLICATION_REQUIRED",
    );
    journal.bindReview(key);
  }
  let record = inspectBound();
  const result = {
    provider: c.provider,
    number: c.number,
    head,
    service: c.name,
    id: key.id,
    generation: key.generation,
  };
  let message;
  const stale = head !== key.head || (service && !matches);
  if (
    closed ||
    stale ||
    ["pending", "verified"].includes(record.cleanup) ||
    Date.parse(record.expires) <= Date.now() ||
    record.desired === "stopped"
  ) {
    // A second database owns this durable intent. A failed comment edit or
    // replay-transaction rollback cannot undo revocation or lose pending work.
    if (record.cleanup !== "verified") record = journal.requestSuspension(key);
    if (record.access !== "revoked") {
      try {
        local(c, "suspend");
      } catch {} // Offline work is recovered by the connector.
      record = inspectBound();
    }
    result.state =
      record.access !== "revoked"
        ? "pending"
        : closed
          ? "closed"
          : stale
            ? "stale"
            : "suspended";
    const reason = closed
      ? "Review closed."
      : stale
        ? "The revision or worktree changed."
        : "Previous access cannot be reused.";
    message =
      reason +
      (record.access === "revoked"
        ? " Private preview revoked."
        : " Suspension requested. Access remains unverified.");
  } else if (
    !published ||
    record.cleanup !== "active" ||
    record.access === "revoked"
  ) {
    result.state = "unavailable";
    message = "Private preview unavailable.";
  } else {
    requireRule(
      record.purpose === (formal ? "pinned-review" : "live-review"),
      "BINDING_CONFLICT",
    );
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
  if (!closed)
    message +=
      "\n\nReview head " +
      head +
      ". Recheck the head before accepting. Prior approvals do not transfer.";
  const withdraw =
    record.desired === "stopped" &&
    record.access === "revoked" &&
    record.cleanup === "pending";
  const comment = await api.upsert(
    message,
    () => {
      // inspectBound rejects a superseded generation. A stop or expiry
      // during the note read still needs a later withdrawal on this one.
      const current = inspectBound();
      if (result.state === service?.kind && published)
        requireRule(
          current.cleanup === "active" &&
            current.desired !== "stopped" &&
            current.access !== "revoked" &&
            expires > Date.now(),
          "PUBLICATION_CHANGED",
        );
    },
    withdraw,
    {
      id: journal.reviewNote(key),
      verified: record.cleanup === "verified",
      create: bind && record.desired === "active",
      start: () => journal.publishingNote(key),
      remember: (id) => journal.publishedNote(key, id),
    },
  );
  if (withdraw) record = journal.confirmWithdrawal(key, comment);
  return { ...result, access: record.access, cleanup: record.cleanup, comment };
}

// Serialize each local installation. A lost response is retried by listing
// existing comments and rereading provider state before another mutation.
export async function transaction(db, c, digest, run) {
  const request = JSON.stringify([c.provider, c.projectId, c.number]);
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const service = hash(JSON.stringify([c.root, c.name]));
  const host = hash(c.url);
  db.exec(
    "PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE",
  );
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS bindings(review TEXT PRIMARY KEY,service TEXT UNIQUE,url TEXT UNIQUE); CREATE TABLE IF NOT EXISTS deliveries(hash TEXT PRIMARY KEY)",
    );
    // Remove legacy paths and origins while retaining the uniqueness fence.
    for (const old of db
      .prepare("SELECT * FROM bindings WHERE service LIKE '[%'")
      .all())
      db.prepare("UPDATE bindings SET service=?,url=? WHERE review=?").run(
        hash(old.service),
        hash(old.url),
        old.review,
      );
    if (!db.prepare("SELECT 1 FROM bindings WHERE review=?").get(request))
      requireRule(
        db.prepare("SELECT count(*) AS total FROM bindings").get().total < 256,
        "BINDINGS_FULL",
      );
    db.prepare("INSERT OR IGNORE INTO bindings VALUES(?,?,?)").run(
      request,
      service,
      host,
    );
    requireRule(
      db
        .prepare(
          "SELECT 1 FROM bindings WHERE review=? AND service=? AND url=?",
        )
        .get(request, service, host),
      "BINDING_CONFLICT",
    );
    // Persist the reservation even if a provider write loses its response.
    // A retry may not switch this review to an unrelated local service.
    db.exec("COMMIT; BEGIN IMMEDIATE");
    if (digest)
      requireRule(
        db.prepare("INSERT OR IGNORE INTO deliveries VALUES(?)").run(digest)
          .changes === 1,
        "REPLAY",
      );
    // Old deliveries can only trigger an authoritative reconciliation.
    if (digest)
      db.exec(
        "DELETE FROM deliveries WHERE rowid <= (SELECT rowid FROM deliveries ORDER BY rowid DESC LIMIT 1 OFFSET 2048)",
      );
    const output = await run();
    db.exec("COMMIT");
    return output;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

// Each listener has one immutable owner binding. A trusted local forwarder
// supplies raw bytes only. Never return provider data or error text over HTTP.
export async function listen(c, deliver, schedule) {
  signingKey(c);
  let busy = false;
  async function run(digest) {
    requireRule(!busy && server.listening, "RECEIVER_BUSY");
    busy = true;
    try {
      const result = await deliver(digest);
      if (result?.cleanup === "verified") server.close();
      return result;
    } catch (error) {
      if (error?.message === "STALE_GENERATION") server.close();
      throw error;
    } finally {
      busy = false;
    }
  }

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
      try {
        await run(digest);
        reply(204);
      } catch (error) {
        reply(error?.message === "REPLAY" ? 204 : 503);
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
  server.once("close", poll(run, schedule));
  return server;
}

// A missed event is recovered by reading provider state again. No payload,
// credentials or failed request is retained or replayed by this timer.
export function poll(deliver, schedule = setTimeout) {
  let timer,
    stopped = false,
    delay = 30000;
  function next() {
    if (!stopped)
      timer = schedule(async () => {
        try {
          const result = await deliver();
          if (result.cleanup === "verified") return;
          delay = 30000;
        } catch (error) {
          if (error.message === "STALE_GENERATION") return;
          delay = Math.min(300000, delay * 2);
        }
        next();
      }, delay);
  }
  next();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

async function main() {
  process.umask(0o077);
  const [path, mode = "sync", ...extra] = process.argv.slice(2);
  requireRule(
    ["sync", "bind", "hook", "listen"].includes(mode) && extra.length === 0,
  );
  const dir = join(homedir(), ".preview-local");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  function readBinding() {
    checkDir(dir);
    requireRule(
      dirname(realpathSync(path)) === realpathSync(dir),
      "PRIVATE_FILE_REQUIRED",
    );
    return JSON.parse(privateText(path));
  }
  const c = readBinding();
  scope(c);
  if (mode === "bind") requireRule(realpathSync(c.root) === c.root);
  const prepare = reviewJob(
    c,
    fetch,
    mode === "listen" ? readBinding : undefined,
  );
  const deliver = async (digest) => {
    checkDir(dir);
    const db = new DatabaseSync(join(dir, "reviews.sqlite"));
    try {
      return await transaction(db, c, digest, async () =>
        reconcile(
          c,
          await prepare(),
          preview,
          inspect,
          undefined,
          mode === "bind",
        ),
      );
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
