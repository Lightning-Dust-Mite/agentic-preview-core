import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { listen, reconcile, transaction } from "./sync.js";

const key = randomBytes(32);
const binding = {
  provider: "github",
  id: crypto.randomUUID(),
  generation: crypto.randomUUID(),
  head: "a".repeat(40),
  projectId: 4,
  repo: "owner/example",
  number: 2,
  branch: "topic",
  name: "app",
  url: "https://app.example.test",
  root: "/project",
  secret: key.toString("hex"),
};
const oldHead = "a".repeat(40);
const payload = JSON.stringify(
  {
    repository: { id: 4, full_name: "owner/example" },
    pull_request: { number: 2, title: "測試", head: { sha: oldHead } },
  },
  null,
  2,
);
const signature =
  "sha256=" +
  createHmac("sha256", binding.secret).update(payload).digest("hex");

function send(
  server,
  { body = payload, headers = {}, path = "/hook", method = "POST" } = {},
) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        port: server.address().port,
        agent: false,
        method,
        path,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(body),
          "x-github-event": "pull_request",
          "x-hub-signature-256": signature,
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () =>
          text
            ? reject(Error("unexpected response body"))
            : resolve(res.statusCode),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

test("signed GitHub HTTP delivery checks current head and persists deduplication across restarts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "review-journal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const actualHead = "b".repeat(40);
  const api = {
    read: async () => ({ closed: false, head: actualHead }),
    upsert: async (message) => calls.push(message),
  };
  const local = (c, op) => {
    calls.push(op);
    return op === "get"
      ? { kind: "git-tree", revision: oldHead }
      : { state: "suspended" };
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const db = new DatabaseSync(join(dir, "reviews.sqlite"));
    const server = await listen(binding, (digest) =>
      transaction(db, binding, digest, () =>
        reconcile(
          binding,
          api,
          local,
          () => ({
            branch: "topic",
            head: oldHead,
          }),
          {
            reviewNote: () => undefined,
            inspectReview: () => ({ access: "unknown", cleanup: "active" }),
            requestSuspension: () => {
              calls.push("intent");
              return { access: "unknown", cleanup: "pending" };
            },
          },
        ),
      ),
    );
    try {
      assert.equal(server.address().address, "127.0.0.1");
      assert.equal(
        await send(server, {
          headers: { "x-github-delivery": String(attempt) },
        }),
        204,
      );
    } finally {
      server.close();
      db.close();
    }
  }
  assert.deepEqual(calls.slice(0, 2), ["intent", "suspend"]);
  assert.equal(calls.length, 3);
  assert.match(calls[2], new RegExp(actualHead));
  assert.ok(!calls[2].includes(binding.url));
});

test("receiver rejects invalid envelopes and unrelated events before sync", async (t) => {
  await assert.rejects(
    listen({ ...binding, secret: "" }, () => {}),
    /NO_SIGNING_SECRET/,
  );
  let calls = 0;
  const server = await listen(binding, () => calls++);
  t.after(() => server.close());
  for (const opts of [
    { method: "PUT" },
    { path: "/hook?name=other" },
    { headers: { Host: "example.test" } },
    { headers: { Origin: "https://example.test" } },
    { headers: { "Content-Type": "text/plain" } },
    { headers: { "Content-Encoding": "gzip" } },
    { headers: { "x-hub-signature-256": [signature, signature] } },
  ])
    assert.equal(await send(server, opts), 400);
  assert.equal(
    await send(server, { headers: { "Content-Length": 2 ** 20 + 1 } }),
    413,
  );
  assert.equal(await send(server, { body: payload + " " }), 403);
  assert.equal(
    await send(server, { headers: { "x-github-event": "push" } }),
    403,
  );
  assert.equal(calls, 0);
});

test("GitLab HTTP delivery is serialized and can retry failed reconciliation", async (t) => {
  const time = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({
    object_kind: "merge_request",
    project: { id: 4, path_with_namespace: "owner/example" },
    object_attributes: { iid: 2 },
  });
  const headers = {
    "webhook-id": "msg",
    "webhook-timestamp": time,
    "webhook-signature":
      "v1," +
      createHmac("sha256", key)
        .update("msg." + time + "." + body)
        .digest("base64"),
  };
  const c = {
    ...binding,
    provider: "gitlab",
    secret: "whsec_" + key.toString("base64"),
  };
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let calls = 0;
  const server = await listen(c, async () => {
    if (++calls === 1) {
      started.resolve();
      await release.promise;
      throw Error("sensitive failure");
    }
  });
  t.after(() => {
    release.resolve();
    server.close();
  });
  const first = send(server, { headers, body });
  await Promise.race([
    started.promise,
    first.then(() => assert.fail("delivery rejected")),
  ]);
  assert.equal(await send(server, { headers, body }), 503);
  release.resolve();
  assert.equal(await first, 503);
  assert.equal(await send(server, { headers, body }), 204);
  assert.equal(calls, 2);
});
