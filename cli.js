#!/usr/bin/env node
import { isDeepStrictEqual } from "node:util";
import http from "node:http";
import { mkdirSync, lstatSync, unlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { z } from "zod";
import {
  checkDir,
  config,
  directory,
  id,
  privateJSON,
  register,
  socketPath,
} from "./registry.js";
import { access, gateway } from "./gateway.js";
const operations = [
  "setup",
  "doctor",
  "list",
  "publish",
  "get",
  "update",
  "share",
  "stop",
];
const input = z.strictObject({
  op: z.enum([...operations, "suspend"]),
  name: id.optional(),
});
const out = (value) => console.log(JSON.stringify(value));
function rpc(query) {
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
    req.on("error", (e) =>
      resolve({
        error: ["EPERM", "EACCES"].includes(e.code)
          ? "SOCKET_PERMISSION_DENIED"
          : "NO_CONNECTOR_FOR_WORKTREE",
      }),
    );
    req.end(JSON.stringify(query));
  });
}
async function handle(query, routes) {
  const parsed = input.safeParse(query);
  if (!parsed.success) return { error: "INVALID_ARGUMENT" };
  const { op, name } = parsed.data;
  if (["setup", "doctor", "list"].includes(op))
    return { services: await Promise.all(routes.map((r) => r.action("get"))) };
  const route = routes.find((r) => r.service.name === name);
  return route ? route.action(op) : { error: "NOT_AUTHORIZED" };
}
async function prepare(services, requireOnline) {
  const routes = await Promise.all(
    services.map(async (service) => {
      try {
        return await register(service);
      } catch {
        if (requireOnline) throw Error("SERVICE_OFFLINE");
        return {
          service,
          active: () => false,
          stop() {},
          restrict() {},
          action: async (op) =>
            ["publish", "update", "share"].includes(op)
              ? { error: "SERVICE_OFFLINE" }
              : { name: service.name, state: "offline" },
        };
      }
    }),
  );
  for (const route of routes) {
    const { name, aud } = route.service;
    const marker = directory + "/suspended-" + aud;
    const action = route.action;
    let suspended = !!lstatSync(marker, { throwIfNoEntry: false });
    route.action = async (op) => {
      if (op === "suspend") {
        suspended = true;
        route.restrict([]);
        if (!lstatSync(marker, { throwIfNoEntry: false }))
          writeFileSync(marker, "suspended\n", {
            flag: "wx",
            mode: 0o600,
            flush: true,
          });
      }
      if (suspended)
        return ["publish", "update", "share"].includes(op)
          ? { error: "REVIEW_SUSPENDED" }
          : { name, state: "suspended" };
      return action(op);
    };
  }
  return routes;
}
async function listen(team, services, routes, listeners, accepting) {
  const server = gateway(routes, access(team));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  checkDir(directory);
  server.listen(48971, "127.0.0.1");
  await once(server, "listening");
  listeners.push(server);
  for (const socket of new Set(services.map((s) => socketPath(s.root)))) {
    const local = routes.filter((r) => socketPath(r.service.root) === socket);
    const api = http.createServer(async (req, res) => {
      try {
        let data = "";
        for await (const chunk of req) {
          data += chunk;
          if (data.length > 512) throw Error();
        }
        const result = accepting()
          ? await handle(JSON.parse(data), local)
          : { error: "UNAVAILABLE" };
        res.end(JSON.stringify(result));
      } catch {
        res.end('{"error":"INVALID_ARGUMENT"}');
      }
    });
    // The exclusive loopback listener serializes connector startup.
    const old = lstatSync(socket, { throwIfNoEntry: false });
    if (old) {
      if (!old.isSocket() || old.uid !== process.getuid()) throw Error();
      unlinkSync(socket);
    }
    api.listen(socket);
    await once(api, "listening");
    listeners.push(api);
  }
}
function reload(path, team, routes) {
  try {
    const next = privateJSON(path, config);
    for (const route of routes) {
      const match = next.services.find(
        (s) =>
          s.host === route.service.host &&
          s.aud === route.service.aud &&
          next.team === team,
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
async function serve(
  path,
  { team, services } = privateJSON(path, config),
  connect,
) {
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
  const refresh = () => (routes.length ? reload(path, team, routes) : stop());
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.on("SIGHUP", refresh);
  try {
    routes = await prepare(services, !!connect);
    if (closed) return;
    await listen(team, services, routes, listeners, () => accepting);
    if (closed) return;
    if (connect) {
      connection = await connect(() => closed);
      connection.exited.then(lost);
      if (
        !(await Promise.all(routes.map((r) => r.owned()))).every(Boolean) ||
        !(await connection.ready())
      )
        throw Error("START_FAILED");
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
async function mcp() {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { StdioServerTransport } =
    await import("@modelcontextprotocol/sdk/server/stdio.js");
  const server = new McpServer({ name: "local-preview", version: "0.1.0-dev" });
  for (const op of operations) {
    const discovery = ["setup", "doctor", "list"].includes(op);
    server.registerTool(
      "preview_" + op,
      {
        description: discovery
          ? "Inspect owner-authorized services in this worktree. No network configuration."
          : op === "share"
            ? "Return private URL for existing approved reviewers only."
            : op + " a private live worktree preview by authorized name.",
        inputSchema: z.strictObject(discovery ? {} : { name: id }),
      },
      async (args) => {
        const result = await rpc({ ...args, op });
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
  if (op === "managed") await (await import("./device.js")).managed(name);
  else if (op === "serve") await serve(name);
  else if (op === "start" && name === undefined)
    await (await import("./provider/start.js")).selfHosted(serve);
  else if (op === "mcp") await mcp();
  else {
    const result =
      rest.length || !input.safeParse({ op, name }).success
        ? { error: "INVALID_ARGUMENT", operations }
        : await rpc({ op, name });
    out(result);
    if (result.error) process.exitCode = 1;
  }
} catch {
  out({
    error: "START_FAILED",
    check:
      op === "start"
        ? "Verify setup files, pinned cloudflared digest, listener PIDs and ports 48971 and 48972."
        : "Verify private config, worktree, listener PID and connector port.",
  });
  process.exit(1);
}
