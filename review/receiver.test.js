import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { listen, reconcile, transaction } from "./sync.js";
import { reviewJob } from "./provider.js";

const key = randomBytes(32);
const binding = {
  provider: "github",
  installationId: 47,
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
    action: "synchronize",
    installation: { id: 47 },
    number: 2,
    repository: { id: 4, full_name: "owner/example" },
    pull_request: {
      number: 2,
      title: "測試",
      base: { repo: { id: 4 } },
      head: { sha: oldHead, repo: { id: 4 } },
    },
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

test("GitHub App job rejects foreign events and rechecks token scope before each reconciliation", async (t) => {
  const config = {
    ...binding,
    botId: 53,
    token: randomBytes(32).toString("hex"),
  };
  const event = JSON.parse(payload);
  const repository = event.repository;
  const one = { total_count: 1, repositories: [repository] };
  const calls = [];
  let response;
  const api = async (url, options) => {
    calls.push(url);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer " + config.token);
    if (url === "https://api.github.com/installation/repositories?per_page=2")
      return response;
    assert.equal(url, "https://api.github.com/repos/owner/example/pulls/2");
    return Response.json({
      number: 2,
      base: { repo: repository },
      state: "closed",
    });
  };
  for (const installationId of [undefined, 0, -1, "47", 1.2, 2 ** 54])
    assert.throws(
      () => reviewJob({ ...config, installationId }, api),
      /INSTALLATION_REQUIRED/,
    );
  const prepare = reviewJob(config, api);
  const db = new DatabaseSync(":memory:");
  let reconciled = 0;
  const server = await listen(config, (digest) =>
    transaction(db, config, digest, async () => {
      const provider = await prepare();
      assert.deepEqual(await provider.read(), { closed: true });
      reconciled++;
    }),
  );
  t.after(() => {
    server.close();
    db.close();
  });
  function signed(diff) {
    const body = JSON.stringify({ ...event, ...diff });
    return send(server, {
      body,
      headers: {
        "x-hub-signature-256":
          "sha256=" +
          createHmac("sha256", config.secret).update(body).digest("hex"),
      },
    });
  }
  for (const diff of [
    { installation: undefined },
    { installation: { id: 99 } },
    { action: "edited" },
    { number: 1 },
    { pull_request: { ...event.pull_request, head: { repo: { id: 5 } } } },
    { pull_request: { ...event.pull_request, base: { repo: { id: 5 } } } },
  ])
    assert.equal(await signed(diff), 403);
  assert.equal(calls.length, 0);

  for (const bad of [
    new Response(null, { status: 401 }),
    new Response(null, { status: 302 }),
    Response.json(one, { status: 206 }),
    Response.json(one, {
      headers: { link: '<https://example.test/>; rel="next"' },
    }),
    Response.json(one, { headers: { "content-range": "items 0-0/2" } }),
    Response.json({ ...one, total_count: 2 }),
    Response.json({ ...one, repositories: [repository, repository] }),
    Response.json({ ...one, repositories: [{ ...repository, id: 7 }] }),
    Response.json({
      ...one,
      repositories: [{ ...repository, full_name: "other/example" }],
    }),
  ]) {
    response = bad;
    assert.equal(await signed({}), 503);
    assert.equal(reconciled, 0);
  }
  assert.equal(calls.length, 9);
  for (const action of ["opened", "synchronize", "closed", "reopened"]) {
    response = Response.json(one);
    assert.equal(await signed({ action }), 204);
    assert.equal(await signed({ action }), 204);
  }
  assert.equal(calls.length, 17);
  assert.equal(reconciled, 4);
});

test("verified webhook cleanup retires only its own receiver after replying", async (t) => {
  const other = await listen({ ...binding, number: 3 }, () => ({}));
  t.after(() => other.close());
  const server = await listen(binding, () => ({ cleanup: "verified" }));
  t.after(() => server.close());
  assert.equal(await send(server), 204);
  assert.equal(server.address(), null);
  assert.equal(other.listening, true);
});

test("poll and webhook share one reconciliation slot and retry pending cleanup", async (t) => {
  const scheduled = [];
  const release = Promise.withResolvers();
  let calls = 0;
  const server = await listen(
    binding,
    async () => {
      if (++calls === 1) {
        await release.promise;
        return { cleanup: "pending" };
      }
      return { cleanup: "verified" };
    },
    (next) => scheduled.push(next),
  );
  t.after(() => {
    release.resolve();
    server.close();
  });
  assert.equal(scheduled.length, 1);
  const polling = scheduled.shift()();
  assert.equal(await send(server), 503);
  assert.equal(calls, 1);
  release.resolve();
  await polling;
  assert.equal(server.listening, true);
  assert.equal(await send(server), 204);
  assert.equal(server.address(), null);
  assert.equal(calls, 2);
});

test("a rotated App token recovers the same pending delivery without rebinding", async (t) => {
  const config = {
    ...binding,
    botId: 53,
    token: randomBytes(32).toString("hex"),
  };
  let current = config,
    reads = 0,
    calls = 0,
    reviews = 0;
  const renew = () => {
    reads++;
    return current;
  };
  const next = randomBytes(32).toString("hex");
  const repository = JSON.parse(payload).repository;
  const prepare = reviewJob(
    config,
    async (url, { headers }) => {
      calls++;
      if (headers.Authorization !== "Bearer " + next)
        return new Response(null, { status: 401 });
      if (
        url === "https://api.github.com/installation/repositories?per_page=2"
      ) {
        // A concurrent rotation may only affect the following reconciliation.
        current = config;
        return Response.json({ total_count: 1, repositories: [repository] });
      }
      assert.equal(url, "https://api.github.com/repos/owner/example/pulls/2");
      reviews++;
      return Response.json({
        number: 2,
        base: { repo: repository },
        state: "closed",
      });
    },
    renew,
  );
  const db = new DatabaseSync(":memory:");
  const server = await listen(config, (digest) =>
    transaction(db, config, digest, async () => {
      const api = await prepare();
      assert.deepEqual(await api.read(), { closed: true });
    }),
  );
  t.after(() => {
    server.close();
    db.close();
  });
  const port = server.address().port;
  assert.equal(await send(server), 503);
  const renewed = { ...config, token: next };
  current = renewed;
  assert.equal(await send(server), 204);
  assert.equal(server.address().port, port);
  assert.equal(await send(server), 204);
  assert.equal(reads, 2);
  assert.equal(calls, 3);
  assert.equal(reviews, 1);
  for (const changes of [
    { token: "" },
    { repo: "owner/other" },
    { number: 7 },
    { generation: crypto.randomUUID() },
    { head: "b".repeat(40) },
    { installationId: 101 },
    { botId: 102 },
    { provider: "gitlab" },
    { secret: randomBytes(32).toString("hex") },
  ]) {
    current = { ...renewed, ...changes };
    await assert.rejects(prepare(), /BINDING_CONFLICT|INVALID_BINDING/);
  }
  assert.equal(calls, 3);
});

test("polling resumes after a GitLab token refresh without stale fallback", async (t) => {
  const config = {
    ...binding,
    provider: "gitlab",
    botId: 53,
    secret: "whsec_" + key.toString("base64"),
    token: randomBytes(32).toString("hex"),
  };
  const next = randomBytes(32).toString("hex");
  const timers = [];
  let current,
    calls = 0;
  const prepare = reviewJob(
    config,
    async (url, { headers }) => {
      calls++;
      assert.equal(headers["PRIVATE-TOKEN"], next);
      assert.equal(
        url,
        "https://gitlab.com/api/v4/projects/4/merge_requests/2",
      );
      return Response.json({ iid: 2, target_project_id: 4, state: "merged" });
    },
    () => {
      if (!current) throw Error("PRIVATE_FILE_REQUIRED");
      return current;
    },
  );
  const server = await listen(
    config,
    async () => {
      const api = await prepare();
      assert.deepEqual(await api.read(), { closed: true });
      return { cleanup: "verified" };
    },
    (run, ms) => timers.push({ run, ms }),
  );
  t.after(() => server.close());
  await timers.shift().run();
  assert.equal(calls, 0);
  assert.equal(server.listening, true);
  assert.equal(timers[0].ms, 60000);
  current = { ...config, token: next };
  await timers.shift().run();
  assert.equal(calls, 1);
  assert.equal(timers.length, 0);
  assert.equal(server.listening, false);
});
