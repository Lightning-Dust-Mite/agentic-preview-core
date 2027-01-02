#!/usr/bin/env node
import { isDeepStrictEqual } from "node:util";
import http from "node:http";
import * as journal from "./lifecycle.js";
import { acquire } from "./provider/lease.js";
import { mkdirSync, lstatSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { z } from "zod";
import manifest from "./package.json" with { type: "json" };
import {
  checkDir,
  config,
  directory,
  id,
  privateJSON,
  register,
  socketPath,
  socketPathError,
} from "./registry.js";
import { access, gateway, browserPolicy } from "./gateway.js";
import { operations, input, listenLocal } from "./ipc.js";
const out = (value) => console.log(JSON.stringify(value));
const selfHostedGuide = "~/.local/share/preview/provider/README.md";
const socketIssue = socketPathError();
function rpc(query) {
  if (socketIssue) return Promise.resolve(socketIssue);
  return new Promise((resolve) => {
    const req = http.request(
      { socketPath: socketPath("."), method: "POST", timeout: 10000 },
      (res) => {
        let body = "";
        res.on("data", (b) => (body += b));
        res.on("error", () => resolve({ error: "UNAVAILABLE" }));
        res.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            resolve({ error: "UNAVAILABLE" });
          }
        });
      },
    );
    req.on("timeout", () => req.destroy());
    // A lost reply can follow a completed operation. Do not infer absence.
    req.on("error", (e) =>
      resolve({
        error: ["EPERM", "EACCES"].includes(e.code)
          ? "SOCKET_PERMISSION_DENIED"
          : ["ENOENT", "ECONNREFUSED"].includes(e.code)
            ? "NO_CONNECTOR_FOR_WORKTREE"
            : "UNAVAILABLE",
      }),
    );
    req.end(JSON.stringify(query));
  });
}
class UnavailableServices extends Error {
  constructor(indexes) {
    super("SERVICE_OFFLINE");
    this.unavailableIndexes = indexes;
  }
}
function requireServices(results) {
  const indexes = results.flatMap((ok, i) => (ok ? [] : [i]));
  if (indexes.length) throw new UnavailableServices(indexes);
}
async function prepare(services, requireOnline) {
  const routes = await Promise.all(
    services.map(async (service) => {
      try {
        return await register(service, journal);
      } catch {
        if (requireOnline) return null;
        return {
          service,
          active: () => false,
          stop() {},
          restrict() {},
          action: async (op) =>
            ["publish", "update", "share", "check"].includes(op)
              ? { error: "SERVICE_OFFLINE" }
              : { name: service.name, state: "offline" },
        };
      }
    }),
  );
  if (requireOnline) requireServices(routes);
  for (const route of routes) {
    const { name, aud } = route.service;
    const marker = directory + "/suspended-" + aud;
    const action = route.action;
    let suspended = !!lstatSync(marker, { throwIfNoEntry: false });
    let recovered;
    route.restoreReview = () => {
      const receipt = journal.retiredReview(route.service);
      if (!receipt) return;
      suspended = true;
      recovered = receipt;
    };
    route.action = async (op, target) => {
      if (op === "suspend") {
        const current = route.current?.();
        if (current && !target?.id) return { error: "STALE_GENERATION" };
        if (target?.id) {
          if (
            !current ||
            target.id !== current.id ||
            target.generation !== current.generation
          )
            return { error: "STALE_GENERATION" };
          const durable = journal.observe(current);
          if (!durable.binding || durable.desired !== "stopped")
            return { error: "NOT_AUTHORIZED" };
        }
        suspended = true;
        route.restrict([]);
        if (!lstatSync(marker, { throwIfNoEntry: false }))
          writeFileSync(marker, "suspended\n", {
            flag: "wx",
            mode: 0o600,
            flush: true,
          });
      }
      if (suspended) {
        if (["publish", "update", "share", "check"].includes(op))
          return { error: "REVIEW_SUSPENDED" };
        const status = { name, state: "suspended" };
        const current = route.current?.() ?? recovered;
        if (!current) return status;
        // A retained denial marker without a matching receipt conveys no
        // cleanup evidence. Match the live journal lookup after compaction.
        if (!current.id) return { ...status, error: "NOT_AUTHORIZED" };
        // The review helper can confirm withdrawal after this route stops
        // polling. Read only the suspended generation, without a heartbeat.
        try {
          return { ...status, lifecycle: journal.observe(current) };
        } catch (error) {
          return { ...status, error: journal.journalError(error) };
        }
      }
      return action(op);
    };
  }
  return routes;
}
function claimConnector() {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  checkDir(directory);
  // Different gateway ports still share route recovery and worktree sockets.
  // Keep ownership past managed readiness until the CLI process exits.
  process.once("exit", acquire(directory, "connector"));
}
async function listen(
  { team, services, listen: port },
  routes,
  listeners,
  accepting,
) {
  const server = gateway(routes, access(team));
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  listeners.push(server);
  journal.recoverRoutes();
  for (const route of routes) route.restoreReview();
  for (const socket of new Set(services.map((s) => socketPath(s.root)))) {
    const local = routes.filter((r) => socketPath(r.service.root) === socket);
    listeners.push(await listenLocal(local, accepting, browserPolicy));
  }
}
function reload(path, { team, listen }, routes) {
  try {
    const next = privateJSON(path, config);
    for (const route of routes) {
      const match = next.services.find(
        (s) =>
          s.host === route.service.host &&
          s.aud === route.service.aud &&
          next.team === team &&
          next.listen === listen,
      );
      if (
        !match ||
        !isDeepStrictEqual(
          { ...match, reviewers: [] },
          { ...route.service, reviewers: [] },
        )
      )
        route.restrict([]);
      else if (
        route.service.reviewers.some((e) => !match.reviewers.includes(e))
      )
        route.restrict(match.reviewers);
    }
  } catch {
    for (const route of routes) route.restrict([]);
  }
}
async function serve(path, settings = privateJSON(path, config), connect) {
  claimConnector();
  const { services } = settings;
  const listeners = [];
  let routes = [],
    accepting = false,
    connection,
    check,
    poll;
  const done = Promise.withResolvers();
  let closed = false;
  function stop() {
    if (closed) return;
    closed = true;
    accepting = false;
    routes.forEach((r) => r.stop());
    done.resolve();
  }
  function lost() {
    if (closed) return;
    out({ error: "TUNNEL_OFFLINE" });
    process.exitCode = 1;
    stop();
  }
  async function probe() {
    if (closed) return;
    if (!(await connection.ready())) return lost();
    if (!closed) poll = setTimeout(probe, 2000);
  }
  const refresh = () =>
    routes.length ? reload(path, settings, routes) : stop();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.on("SIGHUP", refresh);
  try {
    routes = await prepare(services, !!connect);
    if (closed) return;
    await listen(settings, routes, listeners, () => accepting);
    if (closed) return;
    if (connect) {
      connection = await connect(() => closed, listeners[0]);
      connection.exited.then(lost);
      requireServices(await Promise.all(routes.map((r) => r.owned())));
      if (!(await connection.ready())) throw Error("START_FAILED");
      if (closed) return;
      poll = setTimeout(probe, 2000);
    }
    accepting = true;
    check = setInterval(() => routes.forEach((r) => r.active()), 100);
    out({
      connector: "ready",
      services: services.map((s) => s.name),
      ...(connect ? { tunnel: "connected", remoteHealth: "unverified" } : {}),
    });
    await done.promise;
  } finally {
    stop();
    clearInterval(check);
    clearTimeout(poll);
    // Keep the denied gateway bound until the owned tunnel has exited.
    await connection?.stop();
    for (const listener of listeners) {
      listener.close();
      listener.closeAllConnections();
    }
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    process.off("SIGHUP", refresh);
  }
}
const offline = {
  history: {
    description:
      "Inspect this worktree’s redacted preview history, including offline and stopped generations.",
    inputSchema: z.strictObject({}),
  },
  inspect: {
    description:
      "Inspect one generation in this worktree without contacting a connector.",
    inputSchema: z.strictObject({ id: z.uuid() }),
  },
  cleanup: {
    description:
      "Request cleanup for one exact worktree generation. Dry run by default. Never terminates the application.",
    inputSchema: z.strictObject({
      id: z.uuid(),
      generation: z.uuid(),
      apply: z.boolean().optional(),
    }),
  },
};
function offlineResult(op, args, root = ".") {
  try {
    if (!offline[op].inputSchema.safeParse(args).success)
      return { error: "INVALID_ARGUMENT" };
    if (op === "history") return { previews: journal.history(root) };
    if (op === "inspect") return journal.inspect(root, args.id);
    return {
      dryRun: !args.apply,
      lifecycle: journal.cleanup(
        root,
        args.id,
        args.generation,
        args.apply === true,
      ),
    };
  } catch (error) {
    return { error: journal.journalError(error) };
  }
}
async function mcp() {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { StdioServerTransport } =
    await import("@modelcontextprotocol/sdk/server/stdio.js");
  const server = new McpServer({
    name: "local-preview",
    version: manifest.version,
  });
  for (const op of [...operations, ...Object.keys(offline)]) {
    const discovery = ["setup", "doctor", "list"].includes(op);
    server.registerTool(
      "preview_" + op,
      offline[op] ?? {
        description:
          op === "check"
            ? "Record a local-only check of a named, owner-approved running app. Does not publish a URL."
            : discovery
              ? `Inspect owner-authorized services in this worktree. No network configuration. On NO_CONNECTOR_FOR_WORKTREE, confirm the worktree root. For first-time self-hosted setup, direct the owner to ${selfHostedGuide}.`
              : op === "share"
                ? "Return private URL for existing approved reviewers only."
                : op + " a private live worktree preview by authorized name.",
        inputSchema: z.strictObject(discovery ? {} : { name: id }),
      },
      async (args) => {
        const result = offline[op]
          ? offlineResult(op, args)
          : await rpc({ ...args, op });
        return {
          isError: !!result.error,
          structuredContent: result,
          content: [{ type: "text", text: JSON.stringify(result) }],
        };
      },
    );
  }
  await server.connect(new StdioServerTransport());
}
const [op, name, ...rest] = process.argv.slice(2);
try {
  if (socketIssue && ["start", "serve", "managed", "pair"].includes(op)) {
    out(socketIssue);
    process.exitCode = 1;
  } else if (op === "--version" && name === undefined) {
    out({ version: manifest.version });
  } else if (["--help", "-h", "help"].includes(op) && name === undefined) {
    out({
      owner: {
        selfHostedGuide,
        setup:
          "In a trusted owner terminal, follow the Cloudflare guide. Start with a plan, authorize the app and reviewers, then keep the connector running.",
        agentSetup: {
          instructions:
            "Load the installed skill in your client. From the authorized worktree root, choose one command only if preview is not already registered. Codex registers it for your user. Claude Code registers it locally for this project.",
          skill: "~/.local/share/preview/skills/private-preview/SKILL.md",
          codex: 'codex mcp add preview -- "$HOME/.local/bin/preview" mcp',
          claudeCode:
            'claude mcp add --scope local preview -- "$HOME/.local/bin/preview" mcp',
        },
        start: "preview start",
        localOnly: "preview local NAME PID",
        managedRecovery: {
          inspect: "preview inspect ID",
          when: "On the original paired device, inspect the stopped managed preview in its worktree. Only retry from an owner terminal if cleanup is pending, nextAction is retry and any retryAt has passed. Use the ID and GENERATION from that same record. Inspect again afterward.",
          retry: "preview retry ID GENERATION",
          close:
            "preview close ID GENERATION. Owner terminal only, when access is revoked and cleanup stays pending or action-required because the connector was lost without shutdown proof. The controller must confirm the route is released. The result is closed-unverified, never verified; check by hand that no tunnel process or temporary tunnel directory remains.",
          stopIf:
            "For action-required, nextAction inspect or NO_RETRY_AUTHORITY, keep the record and ask the operator to verify shutdown. A missing connector cannot prove cleanup.",
        },
        recovery: [
          "preview owner-history",
          "preview owner-cleanup ID GENERATION --dry-run",
        ],
      },
      worktree: {
        scope:
          "Run from the authorized worktree root. Choose NAME from preview list. Share only with approved reviewers. Use ID and GENERATION from the same preview list --all entry.",
        live: [
          "preview list",
          "preview doctor",
          "preview publish NAME",
          "preview get NAME",
          "preview update NAME",
          "preview share NAME",
          "preview stop NAME",
        ],
        mcp: "preview mcp",
        offline: [
          "preview list --all",
          "preview inspect ID",
          "preview cleanup ID GENERATION --dry-run",
        ],
      },
    });
  } else if (op === "retry") {
    if (!process.stdin.isTTY || !process.stderr.isTTY || rest.length !== 1)
      throw Error("OWNER_REQUIRED");
    out({
      lifecycle: await (await import("./device.js")).retryDevice(name, rest[0]),
    });
  } else if (op === "close") {
    if (!process.stdin.isTTY || !process.stderr.isTTY || rest.length !== 1)
      throw Error("OWNER_REQUIRED");
    out({
      lifecycle: await (await import("./device.js")).closeDevice(name, rest[0]),
    });
  } else if (op === "local") {
    if (!process.stdin.isTTY || !process.stderr.isTTY || rest.length !== 1)
      throw Error("OWNER_REQUIRED");
    const { service } = await (
      await import("./provider/pair.js")
    ).discover(name, rest[0]);
    out({
      name,
      lifecycle: journal.allocate(
        service,
        "local",
        Date.now() + service.seconds * 1000,
      ),
    });
  } else if (
    op === "owner-history" ||
    op === "owner-cleanup" ||
    Object.hasOwn(offline, op) ||
    (op === "list" && name === "--all")
  ) {
    const owner = op.startsWith("owner-");
    if (owner && (!process.stdin.isTTY || !process.stderr.isTTY))
      throw Error("OWNER_REQUIRED");
    const operation = op === "list" ? "history" : op.replace(/^owner-/, "");
    const args =
      operation === "history" && (!name || op === "list") && !rest.length
        ? {}
        : operation === "inspect" && !rest.length
          ? { id: name }
          : operation === "cleanup" &&
              rest.length === 2 &&
              ["--apply", "--dry-run"].includes(rest[1])
            ? { id: name, generation: rest[0], apply: rest[1] === "--apply" }
            : null;
    const result = offlineResult(operation, args, owner ? null : ".");
    out(result);
    if (result.error) process.exitCode = 1;
  } else if (op === "pair") {
    if (rest.length !== 2 || !id.safeParse(rest[0]).success) {
      out({
        error: "PAIRING_FAILED",
        reason: "PAIR_USAGE",
        check:
          "Use preview pair HOST NAME PID. Choose a short alias such as packing-list. Start with a lowercase letter and use up to 40 lowercase letters, digits or hyphens.",
      });
      process.exitCode = 1;
    } else
      try {
        out(await (await import("./provider/pair.js")).pair(name, ...rest));
      } catch {
        out({
          error: "PAIRING_FAILED",
          check:
            "Use an owner terminal at the Git root. Check host, service name, single loopback PID, private transport pin, device settings and existing device file.",
        });
        process.exitCode = 1;
      }
  } else if (op === "managed" && name && !rest.length) {
    claimConnector();
    await (await import("./device.js")).managed(name);
  } else if (op === "serve") await serve(name);
  else if (op === "start" && name === undefined) {
    const { selfHosted, TransportSetupError } =
      await import("./provider/start.js");
    try {
      await selfHosted(serve);
    } catch (error) {
      if (!(error instanceof TransportSetupError)) throw error;
      const reason = error.message;
      const hint = {
        TRANSPORT_MISSING:
          "Create ~/.preview-local/transport.json with mode 0600.",
        TRANSPORT_INVALID:
          "Use a JSON object in ~/.preview-local/transport.json with only a supported binary path and its verified lowercase sha256.",
        TRANSPORT_PRIVATE_REQUIRED:
          "Check that ~/.preview-local/transport.json is a readable regular file you own, at most 1 MiB, with mode 0600.",
        BINARY_UNREADABLE:
          "Check that cloudflared is installed and readable at the configured binary path.",
        BINARY_MISMATCH:
          "The cloudflared digest changed. Verify the binary independently before updating the pin.",
      }[reason];
      out({
        error: "START_FAILED",
        reason,
        check: hint + " See " + selfHostedGuide + ".",
      });
      process.exitCode = 1;
    }
  } else if (op === "mcp") await mcp();
  else {
    const query =
      op === "suspend" && rest.length === 2
        ? { op, name, id: rest[0], generation: rest[1] }
        : { op, name };
    const result =
      (rest.length && !query.id) || !input.safeParse(query).success
        ? { error: "INVALID_ARGUMENT", operations }
        : await rpc(query);
    out(result);
    if (result.error) process.exitCode = 1;
  }
} catch (error) {
  if (error.message === "OWNER_REQUIRED") out({ error: "OWNER_REQUIRED" });
  else if (op === "local")
    out({
      error:
        journal.journalError(error) === "JOURNAL_UNAVAILABLE" &&
        error.message !== "JOURNAL_UNAVAILABLE"
          ? "SERVICE_OFFLINE"
          : journal.journalError(error),
    });
  else if (
    ["retry", "close", "managed"].includes(op) &&
    error.message === "MANAGED_429"
  )
    out({ error: "MANAGED_429", retryAt: error.retryAt });
  else if (op === "retry")
    out({
      error: [
        "NO_RETRY_AUTHORITY",
        "STALE_GENERATION",
        "NOT_AUTHORIZED",
      ].includes(error.message)
        ? error.message
        : "STOP_UNCONFIRMED",
    });
  else if (op === "close")
    out({
      error: [
        "NO_RETRY_AUTHORITY",
        "STALE_GENERATION",
        "NOT_AUTHORIZED",
      ].includes(error.message)
        ? error.message
        : "CLOSE_UNCONFIRMED",
    });
  else if (op === "start" && error instanceof UnavailableServices)
    out({
      error: "START_FAILED",
      unavailableIndexes: error.unavailableIndexes,
      check: `Verify ${error.unavailableIndexes.map((i) => "services[" + i + "]").join(", ")} in ~/.preview-local/cloudflare/connector.json. If an app restarted, follow the PID instructions in ${selfHostedGuide}.`,
    });
  else
    out({
      error: "START_FAILED",
      check:
        op === "start"
          ? "Verify setup files, pinned cloudflared digest, listener PIDs, the configured gateway port (default 48971) and readiness port 48972."
          : "Verify private config, worktree, listener PID and connector port.",
    });
  process.exit(1);
}
