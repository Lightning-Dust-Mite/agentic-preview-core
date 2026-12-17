import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provider, verifyDelivery } from "./provider.js";
import { reconcile, transaction } from "./sync.js";

const id = 37,
  botId = 123,
  number = 2,
  repo = "owner/test",
  branch = "topic",
  sha = "a".repeat(40);
const c = {
  provider: "github",
  projectId: id,
  id: crypto.randomUUID(),
  generation: crypto.randomUUID(),
  head: sha,
  repo,
  botId,
  number,
  branch,
  name: "first",
  root: "/project",
  url: "https://a.example.test",
  token: randomBytes(32).toString("hex"),
};
function lifecycle(purpose = "live-review") {
  let state = {
    purpose,
    desired: "active",
    access: "unverified",
    cleanup: "active",
  };
  return {
    bindReview: () => state,
    publishingNote() {},
    publishedNote() {},
    reviewNote: () => undefined,
    inspectReview: () => state,
    requestSuspension: () =>
      (state = { ...state, access: "unknown", cleanup: "pending" }),
    confirm: () =>
      (state = { ...state, access: "revoked", cleanup: "verified" }),
  };
}
const active = {
  lifecycle: { id: c.id, generation: c.generation },
  kind: "live-worktree",
  state: "published",
  url: c.url,
  expires: new Date(Date.now() + 60000).toISOString(),
};
for (const platform of ["github", "gitlab"]) {
  const gh = platform === "github";
  const config = { ...c, provider: platform };
  const project = { id, full_name: repo, path_with_namespace: repo };
  test(platform + " signed delivery and invalid payloads", () => {
    const key = randomBytes(32);
    const secret = gh ? key.toString("hex") : "whsec_" + key.toString("base64");
    const body = Buffer.from(
      JSON.stringify(
        gh
          ? {
              action: "synchronize",
              number,
              installation: { id: 7 },
              repository: project,
              pull_request: {
                number,
                base: { repo: project },
                head: { repo: project },
              },
            }
          : {
              project,
              object_kind: "merge_request",
              object_attributes: { iid: number },
            },
      ),
    );
    const now = Date.now(),
      time = String(Math.floor(now / 1000));
    const headers = gh
      ? {
          "x-github-event": "pull_request",
          "x-hub-signature-256":
            "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
        }
      : {
          "webhook-id": "msg-test",
          "webhook-timestamp": time,
          "webhook-signature":
            "v1," +
            createHmac("sha256", key)
              .update("msg-test." + time + ".")
              .update(body)
              .digest("base64"),
        };
    const binding = { ...config, secret, installationId: 7 };
    const digest = verifyDelivery(binding, headers, body, now);
    assert.equal(digest.length, 64);
    assert.throws(
      () =>
        verifyDelivery(
          binding,
          headers,
          Buffer.concat([body, Buffer.from(" ")]),
          now,
        ),
      /BAD_SIGNATURE/,
    );
    assert.throws(
      () => verifyDelivery({ ...binding, projectId: 99 }, headers, body, now),
      /UNRELATED/,
    );
    if (!gh)
      assert.throws(
        () => verifyDelivery(binding, headers, body, now + 301000),
        /INVALID_DELIVERY/,
      );
    else
      assert.equal(
        verifyDelivery(
          binding,
          { ...headers, "x-github-delivery": "changed" },
          body,
        ),
        digest,
      );
  });
  test(
    platform +
      " only updates bot note, invalidates stale tree, suspends on closure",
    async () => {
      let remote = gh
        ? {
            number,
            state: "open",
            base: { repo: project },
            head: { repo: project, ref: branch, sha },
          }
        : {
            iid: number,
            target_project_id: id,
            source_project_id: id,
            state: "opened",
            source_branch: branch,
            sha,
          };
      const author = gh ? "user" : "author";
      const items = [
        {
          id: 3,
          [author]: { id: 999 },
          body: "<!-- preview:" + platform + ":37:2 -->\nspoof",
        },
      ];
      const calls = [];
      const send = async (url, options) => {
        const u = new URL(url);
        assert.equal(
          u.origin,
          gh ? "https://api.github.com" : "https://gitlab.com",
        );
        assert.equal(options.redirect, "error");
        const prefix = gh ? "/repos/owner/test/" : "/api/v4/projects/37/";
        const review = prefix + (gh ? "pulls/2" : "merge_requests/2");
        const comments =
          prefix + (gh ? "issues/2/comments" : "merge_requests/2/notes");
        if (u.pathname === review) return Response.json(remote);
        if (options.method === "GET") {
          assert.equal(u.pathname, comments);
          return Response.json(items);
        }
        calls.push(options.method);
        if (options.method === "POST") {
          assert.equal(u.pathname, comments);
          items.push({ id: 4, [author]: { id: botId } });
        } else
          assert.equal(
            u.pathname,
            gh ? prefix + "issues/comments/4" : comments + "/4",
          );
        items[1].body = JSON.parse(options.body).body;
        return Response.json(items[1]);
      };
      const api = provider(config, send);
      let journal = lifecycle();
      let suspensions = 0,
        svc = active;
      const sync = (bind = false) =>
        reconcile(
          config,
          api,
          (cfg, op) => {
            assert.equal(cfg.name, "first");
            if (op === "get") return svc;
            assert.equal(op, "suspend");
            suspensions++;
            journal.confirm();
            return { state: "suspended" };
          },
          () => ({ head: sha, branch }),
          journal,
          bind,
        );
      await sync(true);
      await sync();
      assert.match(items[1].body, /Mutable worktree/);
      assert.deepEqual(calls, ["POST"]);
      journal = lifecycle("pinned-review");
      config.id = crypto.randomUUID();
      config.generation = crypto.randomUUID();
      svc = {
        ...active,
        kind: "git-tree",
        revision: sha,
        lifecycle: { id: config.id, generation: config.generation },
      };
      await sync();
      assert.match(items[1].body, /Committed static snapshot/);
      if (gh) remote.head.sha = "b".repeat(40);
      else remote.sha = "b".repeat(40);
      assert.equal((await sync()).state, "stale");
      assert.ok(!items[1].body.includes(c.url));
      remote.state = gh ? "closed" : "merged";
      await sync();
      assert.equal(suspensions, 1); // Already revoked by the push.
      assert.equal(items.length, 2);
      assert.deepEqual(calls, ["POST", ...Array(3).fill(gh ? "PATCH" : "PUT")]);
      remote.state = gh ? "open" : "opened";
      if (gh) remote.head.repo = { id: 999 };
      else remote.source_project_id = 999;
      await assert.rejects(sync, /FORK/);
    },
  );
}
test("SQLite forbids replay and cross-review cleanup, allows retry after failure", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const ok = () => 42;
    await assert.rejects(
      transaction(db, c, "first", () => {
        throw Error("offline");
      }),
      /offline/,
    );
    assert.equal(await transaction(db, c, "first", ok), 42);
    await assert.rejects(transaction(db, c, "first", ok), /REPLAY/);
    await assert.rejects(
      transaction(db, { ...c, number: 99 }, "next", ok),
      /CONFLICT/,
    );
    assert.equal(
      await transaction(
        db,
        { ...c, number: 99, root: "/other", url: "https://b.example.test" },
        "next",
        ok,
      ),
      42,
    );
  } finally {
    db.close();
  }
});
test("real parallel Git worktrees use their own branch and checkout", async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "preview-review-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("/usr/bin/git", args, {
      cwd: base,
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
      stdio: "pipe",
    });
  git("init", "-b", branch);
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
  git("remote", "add", "origin", "git@github.com:owner/test.git");
  const other = join(base, "other");
  git("worktree", "add", "-b", "other", other);
  const suspended = [];
  const journal = lifecycle();
  const api = {
    read: async () => ({ closed: false, head: sha }),
    upsert: async () => 5,
  };
  const local = (config, op) => {
    if (op === "get") return { ...active, url: config.url };
    assert.equal(op, "suspend");
    suspended.push(config.root);
    journal.confirm();
    return { state: "suspended" };
  };
  const first = { ...c, root: base },
    second = {
      ...c,
      root: other,
      branch: "other",
      url: "https://b.example.test",
    };
  for (const cfg of [first, second])
    assert.equal(
      (await reconcile(cfg, api, local, undefined, journal)).state,
      "live-worktree",
    );
  assert.equal(
    (await reconcile({ ...second, branch }, api, local, undefined, journal))
      .state,
    "stale",
  );
  assert.deepEqual(suspended, [other]);
});

test("never reports closure when the connector only stopped or went offline", async () => {
  const api = {
    read: async () => ({ closed: true }),
    upsert: (message) => {
      assert.ok(!message.includes(c.url));
      assert.match(message, /Access remains unverified/);
      return 1;
    },
  };
  for (const state of ["stopped", "offline", "published"]) {
    const result = await reconcile(
      c,
      api,
      (_, op) => {
        assert.equal(op, "suspend");
        return { state };
      },
      undefined,
      lifecycle(),
    );
    assert.equal(result.state, "pending");
    assert.equal(result.cleanup, "pending");
    assert.equal(result.access, "unknown");
  }
});

for (const name of ["github", "gitlab"])
  test(
    name + " preserves surrounding text on the dedicated bot note",
    async () => {
      const marker = "<!-- preview:" + name + ":37:2 -->";
      const own = {
        id: 7,
        [name === "github" ? "user" : "author"]: { id: botId },
      };
      const send = async (_, request) => {
        if (request.method === "GET")
          return Response.json(own.body ? [own] : []);
        own.body = JSON.parse(request.body).body;
        return Response.json(own);
      };
      const api = provider({ ...c, provider: name }, send);
      await api.upsert("active");
      own.body = "owner notes\n" + own.body + "\nfollow-up";
      await api.upsert("closed");
      assert.ok(own.body.startsWith("owner notes\n" + marker));
      assert.ok(own.body.endsWith("\nfollow-up"));
      assert.ok(own.body.includes("closed"));
      assert.ok(!own.body.includes("active"));
      const saved = own.body;
      for (const invalid of [
        marker + "\r\n" + saved,
        saved.replaceAll("\n", "\r"),
        marker + "\r\nPrivate preview suspended after review closure.",
      ]) {
        own.body = invalid;
        await assert.rejects(api.upsert("closed"), /COMMENT_CONFLICT/);
        assert.equal(own.body, invalid);
      }
      own.body =
        marker +
        "\nPrivate preview suspended after review closure.\nowner note";
      await api.upsert("new generation");
      assert.ok(own.body.endsWith("\nowner note"));
      own.body = marker + "\nmanual edit";
      await assert.rejects(api.upsert("closed"), /COMMENT_CONFLICT/);
      assert.equal(own.body, marker + "\nmanual edit");
    },
  );

for (const name of ["github", "gitlab"]) {
  const gh = name === "github";
  const note = {
    id: 71,
    [gh ? "user" : "author"]: { id: botId },
    body: "<!-- preview:" + name + ":37:2 -->\nwithdrawn\n<!-- /preview -->",
  };
  const next = gh
    ? { link: '<https://untrusted.example.test/notes?page=2>; rel="next"' }
    : { "x-next-page": "2" };
  test(
    name +
      " scans short comment pages before confirming absence or creating a note",
    async () => {
      for (const withdraw of [true, false]) {
        const pages = [];
        const api = provider({ ...c, provider: name }, async (url, options) => {
          const u = new URL(url);
          assert.equal(
            u.origin,
            gh ? "https://api.github.com" : "https://gitlab.com",
          );
          assert.equal(options.method, "GET");
          pages.push(u.searchParams.get("page"));
          return pages.length === 1
            ? Response.json([], {
                headers: gh || withdraw ? next : { "x-total-pages": "2" },
              })
            : Response.json([note]);
        });
        let remembered;
        const id = await api.upsert("withdrawn", () => {}, withdraw, {
          create: !withdraw,
          remember: (value) => {
            remembered = value;
          },
          start: () => assert.fail("duplicate note"),
        });
        assert.equal(id, note.id);
        assert.equal(remembered, note.id);
        assert.deepEqual(pages, ["1", "2"]);
      }
    },
  );

  test(
    name + " rejects incomplete withdrawal reads and ambiguous bot notes",
    async () => {
      for (const reason of ["partial", "duplicate", "limit"]) {
        let calls = 0;
        const api = provider({ ...c, provider: name }, async (_, options) => {
          assert.equal(options.method, "GET");
          calls++;
          if (reason === "partial")
            return Response.json([note], { status: 206 });
          if (reason === "duplicate")
            return calls === 1
              ? Response.json([note], { headers: next })
              : Response.json([{ ...note, id: 72 }]);
          return Response.json([], {
            headers: gh
              ? {
                  link:
                    "<https://untrusted.example.test/notes?page=" +
                    (calls + 1) +
                    '>; rel="next"',
                }
              : { "x-next-page": String(calls + 1) },
          });
        });
        await assert.rejects(
          api.upsert(
            "withdrawn",
            () => {},
            true,
            reason === "limit" ? {} : { id: note.id },
          ),
          reason === "partial"
            ? /BAD_COMMENTS/
            : reason === "duplicate"
              ? /COMMENT_CONFLICT/
              : /COMMENT_PAGE_LIMIT/,
        );
        assert.equal(
          calls,
          reason === "limit" ? 20 : reason === "duplicate" ? 2 : 1,
        );
      }
    },
  );
}

for (const name of ["github", "gitlab"]) {
  const link = (page, rel = "next") =>
    `<https://untrusted.example.test/notes?page=${page}>; rel="${rel}"`;
  const item = {
    id: 10,
    body: "other",
    [name === "github" ? "user" : "author"]: { id: 99 },
  };
  const first = { "x-next-page": "2", "x-total-pages": "2", "x-total": "2" };
  test(
    name +
      " rejects contradictory pagination before posting or confirming absence",
    async () => {
      const cases = [
        [[[], { "x-page": "1", "x-total-pages": "1", "x-total": "1" }]],
        [[[item], { "x-total": "0" }]],
        [[[item], { "x-total": "1.0" }]],
        [
          [[item], first],
          [[], {}],
        ],
        [
          [[item], first],
          [[item], {}],
        ],
        [
          [[item], first],
          [[{ ...item, id: 11 }], { "x-total": "3" }],
        ],
        [
          [[item], first],
          [[{ ...item, id: 11 }], { "x-total-pages": "3" }],
        ],
        [[[item], { "x-next-page": "", "x-total-pages": "2" }]],
        [[[item], { "x-next-page": "2", "x-total-pages": "1" }]],
        [
          [[], { link: link(3) }],
          [[], {}],
        ],
        [
          [[], { link: link(2) }],
          [[], {}],
        ],
        [[[], { "x-next-page": "3" }]],
        [[[], { "x-prev-page": "1" }]],
        [[[], { "x-per-page": "1" }]],
        [[[{}], {}]],
        [[[item, item], {}]],
        [[[], { link: link(1) }]],
        [[[], { link: link("2&page=3") }]],
        [[[], { link: link("2&cursor=abc") }]],
        [[[], { link: link(2) + ", " + link(3) }]],
        [[[], { link: link(2), "x-next-page": "" }]],
        [[[], { link: link(2) + ", " + link(1, "last") }]],
        [[[], { link: '<https://example.test/?after=3>; rel="next"' }]],
        [
          [[], { link: link(2) }],
          [[], { link: link(4, "prev") }],
        ],
      ];
      for (const pages of cases) {
        for (const withdraw of [true, false]) {
          let gets = 0;
          const api = provider({ ...c, provider: name }, async (_, options) => {
            assert.equal(options.method, "GET");
            const [items, headers] = pages[gets++] ?? [[], {}];
            return Response.json(items, { headers });
          });
          await assert.rejects(
            api.upsert("withdrawn", () => {}, withdraw, {
              create: !withdraw,
              start: () => assert.fail("post"),
            }),
            /BAD_COMMENTS/,
          );
        }
      }
    },
  );
  test(
    name +
      " accepts distinct rows across consistent pages and uses only configured review URLs",
    async () => {
      const reads = [];
      const api = provider({ ...c, provider: name }, async (url, options) => {
        const u = new URL(url);
        assert.equal(
          u.origin,
          name === "github" ? "https://api.github.com" : "https://gitlab.com",
        );
        assert.equal(options.method, "GET");
        const page = reads.length + 1;
        reads.push(u.searchParams.get("page"));
        return Response.json([{ ...item, id: 10 + page }], {
          headers: {
            "x-total": "2",
            "x-total-pages": "2",
            "x-page": String(page),
            "x-next-page": page === 1 ? "2" : "",
            link:
              page === 1
                ? link(2) + ", " + link(2, "last")
                : link(1, "prev") + ", " + link(1, "first"),
          },
        });
      });
      assert.equal(await api.upsert("withdrawn", () => {}, true, {}), null);
      assert.deepEqual(reads, ["1", "2"]);
    },
  );
}

test("GitLab accepts its notes route parameters only for the bound MR and complete activity", async () => {
  const first =
    "activity_filter=all_notes&id=37&noteable_id=2&order_by=created_at&page=1&per_page=100&sort=asc";
  const link = (query) =>
    "<http://gitlab.test/api/v4/projects/37/merge_requests/2/notes?" +
    query +
    '>; rel="first"';
  const configured = (providerName, query) =>
    provider({ ...c, provider: providerName }, async (url, options) => {
      assert.equal(options.method, "GET");
      return Response.json([], { headers: { link: link(query) } });
    });
  assert.equal(
    await configured("gitlab", first).upsert("closed", () => {}, true, {}),
    null,
  );
  for (const wrong of [
    first.replace("id=37", "id=38"),
    first.replace("noteable_id=2", "noteable_id=3"),
    first.replace("all_notes", "only_comments"),
    first.replace("created_at", "updated_at"),
    first.replace("asc", "desc"),
    first + "&id=37",
    first + "&noteable_id=2",
    first + "&activity_filter=all_notes",
    first + "&scope=hidden",
  ])
    await assert.rejects(
      configured("gitlab", wrong).upsert("closed", () => {}, true, {}),
      /BAD_COMMENTS/,
    );
  await assert.rejects(
    configured("github", first).upsert("closed", () => {}, true, {}),
    /BAD_COMMENTS/,
  );
});
