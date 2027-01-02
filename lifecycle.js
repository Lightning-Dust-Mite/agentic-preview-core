import { randomUUID, createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { z } from "zod";
import {
  directory,
  checkDir,
  id as serviceName,
  worktreeScope as scope,
} from "./registry.js";

const file = join(directory, "lifecycle.sqlite");
const hash = (...fields) =>
  createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const iso = (n = Date.now()) => new Date(n).toISOString();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const binding = z.strictObject({
  provider: z.enum(["github", "gitlab"]),
  projectId: z.string().regex(/^[1-9]\d{0,19}$/),
  number: z.int().positive(),
  head: revision,
});
const resource = z.strictObject({
  kind: z.enum([
    "route",
    "listener",
    "socket",
    "application",
    "tunnel",
    "review",
    "device-binding",
    "child",
    "temporary-files",
  ]),
  id: z.uuid(),
  ownership: z.enum(["exclusive", "shared", "borrowed", "unknown"]),
  outcome: z.enum(["active", "pending", "released", "retained", "unknown"]),
});
export const lifecycle = z.strictObject({
  version: z.literal(1),
  id: z.uuid(),
  generation: z.uuid(),
  purpose: z.enum(["agent-check", "live-review", "pinned-review"]),
  exposure: z.enum(["local", "self-hosted", "managed"]),
  binding: binding.nullable(),
  desired: z.enum(["active", "stopped"]),
  access: z.enum(["local", "unverified", "unknown", "revoked"]),
  cleanup: z.enum([
    "active",
    "pending",
    "action-required",
    "verified",
    "closed-unverified",
  ]),
  reason: z
    .enum([
      "stopped",
      "expired",
      "unpaired",
      "lease-lost",
      "replaced",
      "review",
      "restart",
      "offline",
      "interrupted",
    ])
    .nullable(),
  nextAction: z.enum(["stop", "none", "retry", "inspect"]),
  createdAt: z.iso.datetime(),
  expires: z.iso.datetime(),
  observedAt: z.iso.datetime(),
  lastContact: z.iso.datetime().nullable().optional(),
  retryAt: z.iso.datetime().nullable(),
  resources: z.array(resource).min(1).max(16),
});
const entry = z.strictObject({
  name: serviceName,
  path: digest,
  scope: digest,
  url: digest.nullable(),
  audience: digest.nullable(),
  device: digest.nullable(),
  managedState: z
    .enum(["allocating", "attached", "detached", "unknown"])
    .nullable(),
  revision: revision.nullable(),
  // Missing on legacy bindings and cleared before any possible POST.
  reviewCreation: z.enum(["unsent", "absent"]).optional(),
  reviewBot: z.int().positive().optional(),
  reviewNote: z.int().positive().nullable().optional(),
  withdrawnNote: z.int().positive().optional(),
  record: lifecycle,
});
const fail = (code) => {
  throw Error(code);
};
const errors = [
  "NOT_AUTHORIZED",
  "STALE_GENERATION",
  "BINDING_CONFLICT",
  "JOURNAL_FULL",
  "JOURNAL_UNAVAILABLE",
  "REVIEW_SUSPENDED",
  "ALREADY_ACTIVE",
];
export const journalError = (error) =>
  errors.includes(error?.message) ? error.message : "JOURNAL_UNAVAILABLE";
function journalFile() {
  const st = lstatSync(file, { bigint: true });
  if (
    !st.isFile() ||
    st.nlink !== 1n ||
    st.uid !== BigInt(process.getuid()) ||
    st.mode & 0o077n
  )
    fail("JOURNAL_UNAVAILABLE");
  return st;
}
// All changes, including the capacity check, share one OS-released writer lock.
// A dry run never creates the directory, schema or database.
function transaction(write, fn) {
  let db;
  try {
    if (!write && !lstatSync(directory, { throwIfNoEntry: false }))
      return fn(null);
    if (write) mkdirSync(directory, { recursive: true, mode: 0o700 });
    checkDir(directory);
    if (!lstatSync(file, { throwIfNoEntry: false })) {
      if (!write) return fn(null);
      try {
        writeFileSync(file, "", { flag: "wx", mode: 0o600 });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    journalFile();
    db = new DatabaseSync(file, { readOnly: !write, timeout: 500 });
    db.exec("PRAGMA trusted_schema=OFF");
    if (write) db.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    const version = db.prepare("PRAGMA user_version").get().user_version;
    if (!version && write) {
      db.exec(
        "CREATE TABLE receipts (id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT; PRAGMA user_version=1",
      );
    } else if (version !== 1) fail("JOURNAL_UNAVAILABLE");
    const result = fn(db);
    if (write) db.exec("COMMIT");
    return result;
  } catch (error) {
    fail(journalError(error));
  } finally {
    db?.close();
  }
}
function decode({ data }) {
  const item = entry.parse(JSON.parse(data));
  // Older journals inferred withdrawal from route closure. Require readback
  // before treating any such receipt as complete or eligible for compaction.
  if (
    item.record.binding &&
    item.record.cleanup === "verified" &&
    !item.withdrawnNote &&
    !(
      item.reviewCreation === "absent" &&
      item.reviewBot &&
      item.reviewNote === undefined
    )
  ) {
    item.record.cleanup = "pending";
    item.record.nextAction = "retry";
    item.record.resources.find((r) => r.kind === "review").outcome = "pending";
  }
  return item;
}
const all = (db) =>
  db
    ? db
        .prepare("SELECT data FROM receipts ORDER BY rowid DESC")
        .all()
        .map(decode)
    : [];
function exact(db, id, generation) {
  return inspectTarget(db, null, id, generation);
}
function save(db, item, oldId = item.record.id) {
  const data = JSON.stringify(entry.parse(item));
  if (
    !db
      .prepare("UPDATE receipts SET id=?, data=? WHERE id=?")
      .run(item.record.id, data, oldId).changes
  )
    fail("STALE_GENERATION");
  return item.record;
}
const reference = (kind, ownership) => ({
  kind,
  id: randomUUID(),
  ownership,
  outcome: "active",
});
// Terminal receipts. closed-unverified is owner-closed after the server
// released the route; it is never a device confirmation.
export const terminal = (r) =>
  r.cleanup === "verified" || r.cleanup === "closed-unverified";
function revoked(record, withdrawn = false) {
  const pending = record.binding !== null && !withdrawn;
  return {
    ...record,
    access: "revoked",
    cleanup: pending ? "pending" : "verified",
    desired: "stopped",
    reason: record.reason ?? "stopped",
    nextAction: pending ? "retry" : "none",
    observedAt: iso(),
    retryAt: null,
    resources: record.resources.map((r) => ({
      ...r,
      outcome:
        r.kind === "review" && pending
          ? "pending"
          : r.ownership === "exclusive"
            ? "released"
            : "retained",
    })),
  };
}
function intent(record, reason) {
  if (terminal(record)) return record;
  const result = {
    ...record,
    desired: "stopped",
    access: record.access === "revoked" ? "revoked" : "unknown",
    cleanup: "pending",
    reason: reason === "review" ? reason : (record.reason ?? reason),
    nextAction: "retry",
    resources: record.resources.map((r) => ({
      ...r,
      outcome: r.outcome === "active" ? "pending" : r.outcome,
    })),
  };
  return record.exposure === "local" ? revoked(result) : result;
}
// A bound review audience is single-use. This marker remains independent of
// bounded receipt retention and contains neither a hostname nor the audience.
function retired(audience) {
  return join(directory, "retired-" + audience);
}
function retire(item) {
  if (!item.record.binding || !item.audience) return;
  const path = retired(item.audience);
  if (!lstatSync(path, { throwIfNoEntry: false }))
    writeFileSync(path, "suspended\n", {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
}
// A restarted connector has no live route generation. A retired audience
// remains suspended even after its receipt is pruned. Only recover an
// observation handle when every persisted service binding still matches.
export function retiredReview(service) {
  const audience = hash(service.aud);
  if (!lstatSync(retired(audience), { throwIfNoEntry: false })) return;
  const root = realpathSync(service.root);
  const current = scope(root);
  const url = hash("https://" + service.host);
  return transaction(false, (db) => {
    const matches = all(db).filter(
      (item) =>
        item.audience === audience &&
        item.scope === current &&
        item.name === service.name &&
        item.url === url &&
        item.revision === (service.revision ?? null) &&
        item.record.exposure === "self-hosted" &&
        item.record.binding &&
        item.record.desired === "stopped",
    );
    if (matches.length !== 1) return {};
    const { id, generation } = matches[0].record;
    return { id, generation };
  });
}

// Separate from the public lifecycle value. Older readers can still open
// the v1 journal and never receive a lease or its recovery digest.
function proof(db, record) {
  if (
    !db
      ?.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='publications'",
      )
      .get()
  )
    return;
  return db
    .prepare(
      "SELECT lease_hash,closed FROM publications WHERE id=? AND generation=?",
    )
    .get(record.id, record.generation);
}
function forgetProof(db, record) {
  if (proof(db, record))
    db.prepare("DELETE FROM publications WHERE id=? AND generation=?").run(
      record.id,
      record.generation,
    );
}
export function allocate(s, exposure, expires, device = null, lease) {
  const root = realpathSync(s.root);
  return transaction(true, (db) => {
    if ((realpathSync(directory) + sep).startsWith(root + sep))
      fail("NOT_AUTHORIZED");
    const now = Date.now(),
      rows = all(db);
    const current = scope(root),
      audience = s.aud ? hash(s.aud) : null;
    if (audience && lstatSync(retired(audience), { throwIfNoEntry: false }))
      fail("REVIEW_SUSPENDED");
    let count = rows.length;
    for (const item of rows.reverse()) {
      const r = item.record;
      if (
        r.exposure === "local" &&
        r.cleanup !== "verified" &&
        Date.parse(r.expires) <= now
      ) {
        item.record = intent(r, "expired");
        save(db, item);
      }
      if (
        terminal(item.record) &&
        (Date.parse(item.record.observedAt) < now - 86400000 || count >= 256)
      ) {
        db.prepare("DELETE FROM receipts WHERE id=?").run(r.id);
        count--;
      } else if (
        exposure !== "managed" &&
        item.record.cleanup !== "verified" &&
        (item.scope === current ||
          (item.record.binding && item.path === hash(root))) &&
        item.name === s.name &&
        r.exposure === exposure
      )
        fail("ALREADY_ACTIVE");
    }
    if (count >= 256) fail("JOURNAL_FULL");
    const local = exposure === "local",
      managed = exposure === "managed";
    const resources = local
      ? []
      : [
          reference("route", "exclusive"),
          reference("listener", "shared"),
          reference("socket", "shared"),
          reference("tunnel", "shared"),
        ];
    if (!s.revision) resources.push(reference("application", "borrowed"));
    const record = {
      version: 1,
      id: randomUUID(),
      generation: randomUUID(),
      purpose: local
        ? "agent-check"
        : s.revision
          ? "pinned-review"
          : "live-review",
      exposure,
      binding: null,
      desired: "active",
      access: local ? "local" : managed ? "unknown" : "unverified",
      cleanup: "active",
      reason: null,
      nextAction: "stop",
      createdAt: iso(now),
      observedAt: iso(now),
      expires: iso(expires),
      retryAt: null,
      resources,
    };
    const data = entry.parse({
      record,
      name: s.name,
      scope: current,
      path: hash(root),
      url: s.host ? hash("https://" + s.host) : null,
      audience,
      device,
      managedState: managed ? "allocating" : null,
      revision: s.revision ?? null,
    });
    db.prepare("INSERT INTO receipts VALUES(?,?)").run(
      record.id,
      JSON.stringify(data),
    );
    if (lease !== undefined) {
      if (
        !managed ||
        !device ||
        z.uuidv4().parse(lease) !== lease.toLowerCase()
      )
        fail("NOT_AUTHORIZED");
      db.exec(
        "CREATE TABLE IF NOT EXISTS publications(id TEXT PRIMARY KEY, generation TEXT NOT NULL, lease_hash TEXT UNIQUE NOT NULL, closed INTEGER NOT NULL CHECK(closed IN(0,1))) STRICT",
      );
      db.prepare("INSERT INTO publications VALUES(?,?,?,0)").run(
        record.id,
        record.generation,
        createHash("sha256").update(lease).digest("hex"),
      );
    }
    return record;
  });
}
// One reader per live managed publication. Each get finishes its own
// SQLite read. Never keep a transaction, row or authorization decision
// across requests or across the two checks of a single request.
export function deliveryReader({ id, generation }) {
  let db;
  function close() {
    const reader = db;
    db = undefined;
    reader?.close();
  }
  try {
    checkDir(directory);
    const opened = journalFile();
    function sameFile() {
      checkDir(directory);
      const st = journalFile();
      return (
        st.dev === opened.dev &&
        st.ino === opened.ino &&
        (st.mode & 0o400n) !== 0n
      );
    }
    db = new DatabaseSync(file, { readOnly: true, timeout: 500 });
    db.exec("PRAGMA trusted_schema=OFF");
    const version = db.prepare("PRAGMA user_version");
    const load = db.prepare(lookup);
    return {
      close,
      active() {
        if (!db) return false;
        try {
          if (!sameFile() || version.get().user_version !== 1) return false;
          const { record } = checkedRecord(load.get(id), null, id, generation);
          return record.desired === "active" && sameFile();
        } catch {
          return false;
        }
      },
    };
  } catch {
    close();
    fail("JOURNAL_UNAVAILABLE");
  }
}

export function observe({ id, generation }, heartbeat = false) {
  return transaction(heartbeat, (db) => {
    const item = exact(db, id, generation);
    if (heartbeat && item.record.desired === "active") {
      item.record.observedAt = iso();
      return save(db, item);
    }
    return item.record;
  });
}
export function requestStop({ id, generation }, reason) {
  return transaction(true, (db) => {
    const item = exact(db, id, generation);
    item.record = intent(item.record, reason);
    return save(db, item);
  });
}
// Only after the in-memory enforcement point denied the route and destroyed streams.
export function released({ id, generation }) {
  return transaction(true, (db) => {
    const item = exact(db, id, generation);
    if (item.record.exposure !== "self-hosted") fail("NOT_AUTHORIZED");
    if (item.record.cleanup === "verified") return item.record;
    retire(item);
    item.record = revoked(item.record);
    return save(db, item);
  });
}
// Invoke only after acquiring connector ownership and binding the gateway.
// No persisted PID, path or port ever authorizes a destructive OS action.
export function recoverRoutes() {
  return transaction(true, (db) => {
    for (const item of all(db)) {
      const r = item.record;
      if (r.exposure === "self-hosted" && r.cleanup !== "verified") {
        retire(item);
        item.record = revoked(intent(r, "restart"));
        save(db, item);
      }
    }
  });
}
function snapshot(r, now) {
  if (terminal(r)) return r;
  if (r.exposure === "local")
    return Date.parse(r.expires) <= now ? intent(r, "expired") : r;
  if (
    r.desired === "active" &&
    (now - Date.parse(r.observedAt) > 30000 || Date.parse(r.expires) <= now)
  )
    return {
      ...r,
      access: "unknown",
      cleanup: "action-required",
      nextAction: "inspect",
    };
  return r;
}
export function history(root) {
  return transaction(false, (db) => {
    const current = root === null ? null : scope(root);
    return all(db)
      .filter((item) => !current || item.scope === current)
      .map(({ name, record }) => ({ name, ...snapshot(record, Date.now()) }));
  });
}
export function inspect(root, id) {
  const record = history(root).find((r) => r.id === id);
  if (!record) fail("NOT_AUTHORIZED");
  return record;
}
const lookup = "SELECT data FROM receipts WHERE id=?";
function inspectTarget(db, root, id, generation) {
  return checkedRecord(db?.prepare(lookup).get(id), root, id, generation);
}
function checkedRecord(row, root, id, generation) {
  if (!row) fail("NOT_AUTHORIZED");
  const item = decode(row);
  if (root !== null && scope(root) !== item.scope) fail("NOT_AUTHORIZED");
  if (item.record.id !== id || item.record.generation !== generation)
    fail("STALE_GENERATION");
  return item;
}
export function cleanup(root, id, generation, apply) {
  return transaction(apply, (db) => {
    const item = inspectTarget(db, root, id, generation);
    if (!apply) return snapshot(item.record, Date.now());
    // Repeating a local stop cannot clear the provider's inspection requirement.
    if (
      terminal(item.record) ||
      item.managedState === "unknown" ||
      (item.record.exposure === "managed" && item.record.desired === "stopped")
    )
      return item.record;
    item.record = intent(item.record, "stopped");
    return save(db, item);
  });
}

function review(c, operation, comment) {
  return transaction(!["inspect", "note"].includes(operation), (db) => {
    const item = exact(db, c.id, c.generation);
    const r = item.record;
    const { provider, projectId, number, head } = c;
    const b = binding.parse({ provider, projectId, number, head });
    if (
      r.exposure !== "self-hosted" ||
      item.path !== hash(c.root) ||
      item.name !== c.name ||
      item.url !== hash(c.url) ||
      (item.revision && item.revision !== head)
    )
      fail("NOT_AUTHORIZED");
    const latest = all(db).find(
      (x) =>
        x.name === item.name &&
        x.path === item.path &&
        x.record.exposure === "self-hosted",
    );
    if (latest?.record.id !== r.id) fail("STALE_GENERATION");
    if (!r.binding && operation === "bind") {
      if (
        scope(c.root) !== item.scope ||
        r.desired !== "active" ||
        Date.parse(r.expires) <= Date.now()
      )
        fail("STALE_GENERATION");
      item.reviewBot = z.int().positive().parse(c.botId);
      item.reviewCreation = "unsent";
      r.binding = b;
      r.resources.push(reference("review", "exclusive"));
      return save(db, item);
    }
    if (
      !r.binding ||
      JSON.stringify(r.binding) !== JSON.stringify(b) ||
      (item.reviewBot && item.reviewBot !== c.botId)
    )
      fail("BINDING_CONFLICT");
    if (operation === "note")
      return (
        item.reviewNote ??
        item.withdrawnNote ??
        (item.reviewNote === null ? null : undefined)
      );
    if (operation === "publishing") {
      if (
        item.reviewNote !== undefined ||
        item.withdrawnNote ||
        r.desired !== "active"
      )
        fail("BINDING_CONFLICT");
      delete item.reviewCreation;
      item.reviewNote = null;
      return save(db, item);
    }
    if (operation === "published") {
      if (
        item.reviewCreation === "absent" ||
        (item.reviewNote && item.reviewNote !== comment)
      )
        fail("BINDING_CONFLICT");
      delete item.reviewCreation;
      item.reviewNote = z.int().positive().parse(comment);
      return save(db, item);
    }
    if (operation === "withdraw") {
      if (
        r.desired !== "stopped" ||
        r.access !== "revoked" ||
        !r.resources.some(
          (ref) => ref.kind === "route" && ref.outcome === "released",
        )
      )
        fail("STALE_GENERATION");
      // An empty provider list is evidence only for a new binding which
      // never entered creation. Revalidate under the same writer lock.
      if (comment === null) {
        if (
          !item.reviewBot ||
          item.reviewNote !== undefined ||
          item.withdrawnNote ||
          !item.reviewCreation
        )
          fail("BINDING_CONFLICT");
        item.reviewCreation = "absent";
        item.record = revoked(r, true);
        return save(db, item);
      }
      if (
        (item.reviewNote ?? item.withdrawnNote) !== comment ||
        (item.withdrawnNote && item.withdrawnNote !== comment)
      )
        fail("BINDING_CONFLICT");
      if (r.cleanup === "verified") return r;
      item.reviewBot = z.int().positive().parse(c.botId);
      item.withdrawnNote = z.int().positive().parse(comment);
      item.record = revoked(r, true);
      return save(db, item);
    }
    if (operation !== "suspend" || r.cleanup === "verified")
      return snapshot(r, Date.now());
    item.record = intent(r, "review");
    return save(db, item);
  });
}
export const bindReview = (c) => review(c, "bind");
export const inspectReview = (c) => review(c, "inspect");
export const reviewNote = (c) => review(c, "note");
export const publishingNote = (c) => review(c, "publishing");
export const publishedNote = (c, id) => review(c, "published", id);
export const requestSuspension = (c) => review(c, "suspend");
// Owner helper only, after independently reading back the final bot note.
export const confirmWithdrawal = (c, comment) => review(c, "withdraw", comment);

// A local intent exists before contacting the control plane. Replace its temporary
// identity only once and only with a complete authenticated lease response.
export const deviceScope = ({ management, device }) => hash(management, device);
function managedReceipt(target, value) {
  const r = managedRecord(value);
  if (r.id !== target.id || r.generation !== target.generation)
    fail("STALE_GENERATION");
  return r;
}
function managedRecord(value) {
  const r = lifecycle.parse(value);
  if (
    r.exposure !== "managed" ||
    r.purpose !== "live-review" ||
    r.binding !== null
  )
    fail("STALE_GENERATION");
  return r;
}
export function attachManaged(reservation, publication) {
  return transaction(true, (db) => {
    const item = exact(db, reservation.id, reservation.generation);
    if (
      item.managedState !== "allocating" ||
      !item.device ||
      item.record.desired !== "active"
    )
      fail("STALE_GENERATION");
    const record = managedReceipt(publication, publication.lifecycle);
    if (
      record.desired !== "active" ||
      record.cleanup !== "active" ||
      record.access !== "unverified" ||
      Date.parse(record.expires) < publication.expires * 1000
    )
      fail("STALE_GENERATION");
    item.record = record;
    forgetProof(db, reservation);
    item.managedState = "attached";
    return save(db, item, reservation.id);
  });
}
// The raw nonce goes only to the supervisor over its inherited IPC pipe.
// The journal stores a digest for this one attached generation. A receipt
// alone never permits signalling another process or changing remote state.
export function watchTransport({ id, generation }) {
  return transaction(true, (db) => {
    const item = exact(db, id, generation);
    if (
      !item.device ||
      item.managedState !== "attached" ||
      item.record.desired !== "active"
    )
      fail("STALE_GENERATION");
    db.exec(
      "CREATE TABLE IF NOT EXISTS supervisors(id TEXT PRIMARY KEY, generation TEXT NOT NULL, proof TEXT NOT NULL, closed INTEGER NOT NULL CHECK(closed IN(0,1))) STRICT",
    );
    // Old versions may have compacted verified receipts without this table.
    db.exec(
      "DELETE FROM supervisors WHERE NOT EXISTS (SELECT 1 FROM receipts WHERE receipts.id=supervisors.id)",
    );
    const nonce = randomUUID();
    db.prepare("INSERT INTO supervisors VALUES(?,?,?,0)").run(
      id,
      generation,
      hash(nonce),
    );
    return { id, generation, nonce };
  });
}
export function confirmTransport({ id, generation, nonce }) {
  transaction(true, (db) => {
    const item = exact(db, id, generation);
    if (
      item.managedState !== "attached" ||
      !db
        .prepare(
          "UPDATE supervisors SET closed=1 WHERE id=? AND generation=? AND proof=? AND closed=0",
        )
        .run(id, generation, hash(nonce)).changes
    )
      fail("STALE_GENERATION");
  });
}
function takeTransport(db, { id, generation }) {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='supervisors'",
      )
      .get()
  )
    return false;
  return (
    db
      .prepare(
        "DELETE FROM supervisors WHERE id=? AND generation=? RETURNING closed",
      )
      .get(id, generation)?.closed === 1
  );
}
// Only a confirmed supervisor exit and local close can set this durable proof.
// A subsequent device process may retry the acknowledgement, never infer proof.
export function detachManaged(target, confirmed) {
  return transaction(true, (db) => {
    const item = exact(db, target.id, target.generation);
    if (!item.device || !item.managedState) fail("NOT_AUTHORIZED");
    takeTransport(db, target);
    item.record = intent(item.record, "stopped");
    if (confirmed && item.managedState === "allocating" && proof(db, target))
      db.prepare(
        "UPDATE publications SET closed=1 WHERE id=? AND generation=?",
      ).run(target.id, target.generation);
    if (confirmed && item.managedState === "attached")
      item.managedState = "detached";
    else {
      item.managedState = "unknown";
      item.record.cleanup = "action-required";
      item.record.nextAction = "inspect";
    }
    return save(db, item);
  });
}
// Only after acquiring both the exclusive gateway and this checkout's
// owner socket. An interrupted connector has lost its in-memory route.
// That is not proof of supervisor exit. Persist the intent before any IO.
export function recoverManaged(service, device) {
  const current = scope(realpathSync(service.root));
  transaction(true, (db) => {
    for (const item of all(db)) {
      const r = item.record;
      if (
        !device ||
        item.device !== device ||
        item.scope !== current ||
        item.name !== service.name ||
        r.exposure !== "managed" ||
        terminal(r) ||
        !["allocating", "attached"].includes(item.managedState)
      )
        continue;
      item.record = intent(r, "restart");
      if (item.managedState === "attached" && takeTransport(db, r)) {
        item.managedState = "detached";
      } else {
        item.record.cleanup = "action-required";
        item.record.nextAction = "inspect";
        item.managedState = "unknown";
      }
      save(db, item);
    }
  });
}

// An allocation without a confirmed remote binding has only local IDs.
// Never send them to the operator or acknowledge an unobserved detach.
export function managedRetries(device) {
  return transaction(false, (db) =>
    all(db).flatMap((item) => {
      const record = item.record;
      if (
        !device ||
        item.device !== device ||
        record.exposure !== "managed" ||
        record.desired !== "stopped" ||
        terminal(record)
      )
        return [];
      if (item.managedState === "detached") return [{ record, detached: true }];
      const lost = item.managedState === "unknown" && proof(db, record);
      if (lost)
        return [
          {
            record,
            detached: lost.closed === 1,
            leaseHash: digest.parse(lost.lease_hash),
          },
        ];
      if (
        item.managedState === "unknown" &&
        record.access !== "revoked" &&
        record.resources.some(
          (r) =>
            r.kind === "route" &&
            r.ownership === "exclusive" &&
            r.id === record.id,
        ) &&
        record.resources.some(
          (r) =>
            r.kind === "device-binding" &&
            r.ownership === "exclusive" &&
            r.id === record.generation,
        )
      )
        return [{ record, detached: false }];
      return [];
    }),
  );
}
export function pendingManaged(device) {
  return managedRetries(device)
    .filter((item) => item.detached && !item.leaseHash)
    .map((item) => item.record);
}
// Bind a lost publication once. An authenticated lookup recovers
// the remote generation. It cannot attest local shutdown.
export function recoverPublication(target, device, leaseHash, value) {
  return transaction(true, (db) => {
    const item = exact(db, target.id, target.generation);
    const lost = proof(db, item.record);
    if (
      !device ||
      item.device !== device ||
      item.managedState !== "unknown" ||
      item.record.desired !== "stopped" ||
      !lost ||
      lost.lease_hash !== leaseHash
    )
      fail("STALE_GENERATION");
    const r = managedRecord(value);
    const active = r.desired === "active";
    if (
      (active
        ? r.access !== "unverified" || r.cleanup !== "active"
        : r.access !== "revoked" ||
          !["pending", "action-required"].includes(r.cleanup)) ||
      !r.resources.some(
        (ref) =>
          ref.kind === "device-binding" &&
          ref.ownership === "exclusive" &&
          ref.id === r.generation &&
          ref.outcome === (active ? "active" : "pending"),
      ) ||
      !r.resources.some(
        (ref) =>
          ref.kind === "route" &&
          ref.ownership === "exclusive" &&
          ref.id === r.id,
      )
    )
      fail("STALE_GENERATION");
    forgetProof(db, item.record);
    // Keep the provider's stop evidence even if the follow-up request is lost.
    item.record = active ? intent(r, "interrupted") : r;
    if (lost.closed === 1) item.managedState = "detached";
    else {
      item.record.cleanup = "action-required";
      item.record.nextAction = "inspect";
    }
    return save(db, item, target.id);
  });
}
// Owner-only close of a revoked generation that never received a device
// witness. Requires the server's positive closed-unverified receipt, which it
// issues only after releasing the route. Never infers shutdown locally.
function closable(db, item, device) {
  return (
    device &&
    item.device === device &&
    item.managedState === "unknown" &&
    item.record.desired === "stopped" &&
    item.record.access === "revoked" &&
    ["pending", "action-required"].includes(item.record.cleanup) &&
    !proof(db, item.record)
  );
}
// Read-only check run before the controller is asked to change anything.
export function closePreflight(target, device) {
  return transaction(false, (db) => {
    const item = exact(db, target.id, target.generation);
    if (!device || item.device !== device) fail("NOT_AUTHORIZED");
    if (!closable(db, item, device)) fail("STALE_GENERATION");
    return true;
  });
}
export function closeUnverified(target, device, value) {
  return transaction(true, (db) => {
    const item = exact(db, target.id, target.generation);
    if (!device || item.device !== device) fail("NOT_AUTHORIZED");
    const r = managedReceipt(target, value);
    const has = (kind, id, outcome) =>
      r.resources.some(
        (ref) => ref.kind === kind && ref.id === id && ref.outcome === outcome,
      );
    if (
      !closable(db, item, device) ||
      r.desired !== "stopped" ||
      r.access !== "revoked" ||
      r.cleanup !== "closed-unverified" ||
      r.nextAction !== "none" ||
      !has("route", r.id, "released") ||
      !r.resources.some(
        (ref) =>
          ref.kind === "device-binding" &&
          ref.id === r.generation &&
          ref.outcome !== "released",
      ) ||
      !item.record.resources.every(
        (old) =>
          old.ownership !== "exclusive" ||
          r.resources.some(
            (ref) =>
              ref.kind === old.kind &&
              ref.id === old.id &&
              ref.ownership === old.ownership,
          ),
      )
    )
      fail("STALE_GENERATION");
    item.record = r;
    return save(db, item);
  });
}
export function managedFeedback(target, value, retryAt = null) {
  return transaction(true, (db) => {
    const item = exact(db, target.id, target.generation);
    if (!item.managedState || item.record.desired !== "stopped")
      fail("STALE_GENERATION");
    if (terminal(item.record)) return item.record;
    const previous = item.record.retryAt;
    if (value) {
      const r = managedReceipt(target, value);
      if (
        r.desired !== "stopped" ||
        r.access !== "revoked" ||
        r.cleanup === "active" ||
        // Only closeUnverified, which checks the owner and the receipt,
        // may write this terminal state.
        r.cleanup === "closed-unverified"
      )
        fail("STALE_GENERATION");
      if (
        r.cleanup === "verified" &&
        (item.managedState !== "detached" ||
          !r.resources.some(
            (ref) =>
              ref.kind === "device-binding" &&
              ref.id === r.generation &&
              ref.outcome === "released",
          ) ||
          !r.resources.some(
            (ref) =>
              ref.kind === "route" &&
              ref.id === r.id &&
              ref.outcome === "released",
          ))
      )
        fail("STALE_GENERATION");
      // A delayed stop can arrive after a detach or route release in the
      // same second. Keep the entire newer receipt, never combine partial
      // releases to infer completion. Still honor the longer retry deadline.
      const regressed = item.record.resources.some(
        (old) =>
          old.ownership === "exclusive" &&
          old.outcome === "released" &&
          !r.resources.some(
            (ref) =>
              ref.kind === old.kind &&
              ref.id === old.id &&
              ref.ownership === old.ownership &&
              ref.outcome === "released",
          ),
      );
      if (regressed) item.record.retryAt = r.retryAt;
      else item.record = r;
      if (item.managedState !== "detached") {
        item.record.cleanup = "action-required";
        item.record.nextAction = "inspect";
      }
    } else item.record.retryAt = retryAt;
    // A detached acknowledgement or local failure cannot shorten a live cooldown.
    if (item.record.cleanup === "verified") item.record.retryAt = null;
    else if (
      Date.parse(previous) > Date.now() &&
      (item.record.retryAt === null ||
        Date.parse(previous) > Date.parse(item.record.retryAt))
    )
      item.record.retryAt = previous;
    return save(db, item);
  });
}
