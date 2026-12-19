import http from "node:http";
import { lstatSync, unlinkSync } from "node:fs";
import { once } from "node:events";
import { z } from "zod";
import { id, socketPath, socketPathError } from "./registry.js";

export const operations = [
  "setup",
  "doctor",
  "check",
  "list",
  "publish",
  "get",
  "update",
  "share",
  "stop",
];
export const input = z.union([
  z.strictObject({
    op: z.enum([...operations, "suspend"]),
    name: id.optional(),
  }),
  z.strictObject({
    op: z.literal("suspend"),
    name: id,
    id: z.uuid(),
    generation: z.uuid(),
  }),
]);
async function handle(query, routes, browserPolicy) {
  const parsed = input.safeParse(query);
  if (!parsed.success) return { error: "INVALID_ARGUMENT" };
  const { op, name } = parsed.data;
  if (["setup", "doctor", "list"].includes(op))
    return {
      services: await Promise.all(
        routes.map((r) => r.action(op === "doctor" ? "doctor" : "get")),
      ),
      ...(op === "doctor" && browserPolicy ? { browserPolicy } : {}),
    };
  const route = routes.find((r) => r.service.name === name);
  return route ? route.action(op, parsed.data) : { error: "NOT_AUTHORIZED" };
}
// Call only after acquiring the exclusive loopback listener and checking
// the owner directory. Expose only the routes in this physical worktree.
export async function listenLocal(local, accepting, browserPolicy) {
  const socket = socketPath(local[0].service.root);
  const issue = socketPathError(socket);
  if (issue) throw Error(issue.error);
  if (local.some((r) => socketPath(r.service.root) !== socket)) throw Error();
  const api = http.createServer(
    {
      requestTimeout: 5000,
      headersTimeout: 5000,
      connectionsCheckingInterval: 1000,
    },
    async (req, res) => {
      res.setHeader("Connection", "close");
      try {
        let data = "";
        for await (const chunk of req) {
          data += chunk;
          if (data.length > 512) throw Error();
        }
        const result =
          accepting() &&
          local.every(
            (r) =>
              socketPath(r.service.root) === socket &&
              (!r.matchesRoot || r.matchesRoot()),
          )
            ? await handle(JSON.parse(data), local, browserPolicy)
            : { error: "UNAVAILABLE" };
        res.end(JSON.stringify(result));
      } catch {
        res.end('{"error":"INVALID_ARGUMENT"}');
      }
    },
  );
  // The exclusive loopback listener serializes connector startup.
  const old = lstatSync(socket, { throwIfNoEntry: false });
  if (old) {
    if (!old.isSocket() || old.uid !== process.getuid()) throw Error();
    unlinkSync(socket);
  }
  api.listen(socket);
  await once(api, "listening");
  return api;
}
