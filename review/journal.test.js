import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { signedDelivery } from "./delivery-fixture.js";
import {
  mkdtempSync,
  existsSync,
  mkdirSync,
  rmSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = realpathSync(mkdtempSync(join(tmpdir(), "preview-review-")));
process.env.HOME = home;
test.after(() => rmSync(home, { recursive: true, force: true }));
const journal = await import("../lifecycle.js");
const { register } = await import("../registry.js");
const { listen, reconcile, transaction } = await import("./sync.js");
const { provider, verifyDelivery } = await import("./provider.js");

for (const platform of ["github", "gitlab"])
  test(
    platform +
      " simulated review on a real pinned route with an independent local check",
    async (t) => {
      const root = join(home, platform);
      mkdirSync(root);
      const git = (...args) =>
        execFileSync("/usr/bin/git", args, {
          cwd: root,
          env: {
            PATH: "/usr/bin:/bin",
            HOME: home,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
          },
          encoding: "utf8",
          timeout: 10000,
        }).trim();
      git("init", "-q", "-b", "topic");
      git(
        "remote",
        "add",
        "origin",
        "https://" + platform + ".com/team/app.git",
      );
      mkdirSync(join(root, "public"));
      const commit = (text) => {
        writeFileSync(join(root, "public/index.html"), text);
        git("add", "public");
        git(
          "-c",
          "user.email=bot@example.test",
          "-c",
          "user.name=Fixture",
          "commit",
          "-qm",
          "snapshot",
        );
        return git("rev-parse", "HEAD");
      };
      const sentinel = spawn(
        process.execPath,
        ["-e", "process.stdin.pipe(process.stdout)"],
        { cwd: home, env: {}, stdio: ["pipe", "pipe", "ignore"] },
      );
      t.after(() => sentinel.stdin.end());
      const live = journal.allocate(
        { root, name: "web", seconds: 300 },
        "local",
        Date.now() + 300000,
      );
      const gh = platform === "github";
      const project = { id: 31, full_name: "team/app" };
      let head = commit("first"),
        closed = false,
        deny = false,
        ignore = false,
        loseReply = false,
        onList,
        onWrite,
        note;
      const send = async (url, options) => {
        if (url.endsWith("/7"))
          return Response.json(
            gh
              ? {
                  number: 7,
                  base: { repo: project },
                  state: closed ? "closed" : "open",
                  head: { sha: head, repo: project, ref: "topic" },
                }
              : {
                  iid: 7,
                  target_project_id: 31,
                  source_project_id: 31,
                  source_branch: "topic",
                  state: closed ? "merged" : "opened",
                  sha: head,
                },
          );
        if (options.method === "GET") {
          onList?.();
          return Response.json(note ? [note] : []);
        }
        if (deny) return new Response(null, { status: 403 });
        assert.equal(options.method, note ? (gh ? "PATCH" : "PUT") : "POST");
        const reply = {
          id: 11,
          body: JSON.parse(options.body).body,
          [gh ? "user" : "author"]: { id: 19 },
        };
        if (!ignore) note = reply;
        onWrite?.(options.method);
        if (loseReply) throw Error("LOST_REPLY");
        return Response.json(reply);
      };
      async function publish(bind = true) {
        const route = await register(
          {
            root,
            name: "web",
            host: platform + ".example.test",
            aud: randomBytes(32).toString("hex"),
            revision: head,
            folder: "public",
            seconds: 180,
            reviewers: ["review@example.test"],
          },
          journal,
        );
        const service = await route.action("publish");
        const { id, generation } = service.lifecycle;
        const config = {
          root,
          id,
          generation,
          head,
          provider: platform,
          name: "web",
          projectId: 31,
          repo: "team/app",
          number: 7,
          branch: "topic",
          url: service.url,
          botId: 19,
          token: randomBytes(32).toString("hex"),
        };
        const api = provider(config, send);
        const local = (c, op) => {
          if (op === "get" && existsSync(root)) return service;
          // Disconnected. Only the real route's journal reader can drain it.
          throw Error("OFFLINE");
        };
        const sync = (bind = false) =>
          reconcile(config, api, local, undefined, journal, bind);
        await assert.rejects(sync(), /BINDING_CONFLICT/);
        if (!bind) return { sync, route, config };
        assert.equal((await sync(true)).state, "git-tree");
        assert.ok(note.body.includes(service.url));
        return { sync, route, config };
      }
      // Stop on the first empty comments page, before any create request.
      const unsent = await publish(false);
      onList = () => unsent.route.stop();
      await assert.rejects(unsent.sync(true), /PUBLICATION_CHANGED/);
      onList = undefined;
      assert.equal(journal.observe(unsent.config).cleanup, "pending");
      assert.equal(note, undefined);
      onList = () => {
        throw Error("OFFLINE");
      };
      await assert.rejects(unsent.sync(), /OFFLINE/);
      assert.equal(journal.observe(unsent.config).cleanup, "pending");
      onList = undefined;
      const recovered = await unsent.sync();
      assert.equal(recovered.comment, null);
      assert.equal(recovered.access, "revoked");
      assert.equal(recovered.cleanup, "verified");
      assert.equal((await unsent.sync()).cleanup, "verified");
      assert.equal(journal.observe(unsent.config).cleanup, "verified");
      assert.equal(note, undefined);
      // A POST with a lost reply could still be in flight. An empty read
      // cannot release this generation. Recover the actual provider note.
      const uncertain = await publish(false);
      await assert.rejects(unsent.sync(), /STALE_GENERATION/);
      loseReply = true;
      await assert.rejects(uncertain.sync(true), /LOST_REPLY/);
      loseReply = false;
      const delayed = note;
      note = undefined;
      uncertain.route.stop();
      await assert.rejects(uncertain.sync(), /UNCONFIRMED_COMMENT/);
      assert.equal(journal.observe(uncertain.config).cleanup, "pending");
      note = delayed;
      assert.equal((await uncertain.sync()).cleanup, "verified");
      assert.ok(!note.body.includes(uncertain.config.url));

      // A provider can accept a publication before the local stop and
      // return its acknowledgement after the route has already drained.
      note = undefined;
      for (const method of ["POST", gh ? "PATCH" : "PUT"]) {
        const writing = await publish(false);
        onWrite = (verb) => {
          assert.equal(verb, method);
          writing.route.stop();
        };
        await assert.rejects(writing.sync(true), /PUBLICATION_CHANGED/);
        onWrite = undefined;
        assert.equal(writing.route.active(), false);
        const pending = journal.observe(writing.config);
        assert.equal(pending.access, "revoked");
        assert.equal(pending.cleanup, "pending");
        assert.ok(note.body.includes(writing.config.url));
        const noteId = note.id;
        note.id++;
        await assert.rejects(writing.sync(), /COMMENT_CONFLICT/);
        assert.equal(journal.observe(writing.config).cleanup, "pending");
        note.id = noteId;
        const recovered = await writing.sync();
        assert.equal(recovered.comment, noteId);
        assert.equal(recovered.cleanup, "verified");
        assert.ok(!note.body.includes(writing.config.url));
      }

      // A local stop during a provider read must not strand the old link
      // when no further events arrive for this still-open review.
      const stopping = await publish();
      const scheduled = [];
      onList = () => stopping.route.stop();
      async function receive(review) {
        const secret =
          platform === "github"
            ? randomBytes(32).toString("hex")
            : "whsec_" + randomBytes(32).toString("base64");
        const server = await listen(
          { ...review.config, installationId: 47, secret },
          () => review.sync(),
          (next) => scheduled.push(next),
        );
        t.after(() => server.close());
        return server;
      }
      const receiver = await receive(stopping);
      await scheduled.shift()();
      onList = undefined;
      assert.equal(journal.observe(stopping.config).cleanup, "pending");
      assert.ok(note.body.includes(stopping.config.url));
      assert.equal(receiver.listening, true);
      assert.equal(scheduled.length, 1);
      await scheduled.shift()();
      assert.equal(receiver.address(), null);
      assert.equal(scheduled.length, 0);
      assert.equal(journal.observe(stopping.config).cleanup, "verified");
      assert.ok(!note.body.includes(stopping.config.url));

      const first = await publish();
      const oldClose = signedDelivery(first.config, gh ? "closed" : "close");
      head = commit("second");
      deny = true;
      await assert.rejects(first.sync(), /PROVIDER_403/);
      assert.equal(first.route.current().cleanup, "active");
      assert.equal(journal.observe(first.route.current()).cleanup, "pending");
      await first.route.action("get");
      assert.equal(first.route.active(), false);
      const status = () => journal.observe(first.config);
      const outcome = (kind) =>
        status().resources.find((r) => r.kind === kind).outcome;
      assert.equal(status().access, "revoked");
      assert.equal(status().cleanup, "pending");
      assert.equal(outcome("route"), "released");
      assert.equal(outcome("review"), "pending");
      journal.recoverRoutes();
      await assert.rejects(first.sync(), /PROVIDER_403/);
      assert.equal(status().cleanup, "pending");
      deny = false;
      const original = note;
      for (const changed of [
        { ...note, body: note.body.split("\n").slice(1).join("\n") },
        { ...note, id: 92 },
        undefined,
      ]) {
        note = changed;
        await assert.rejects(first.sync(), /COMMENT_CONFLICT/);
        assert.equal(note, changed);
        assert.equal(status().cleanup, "pending");
      }
      note = original;
      // A successful provider response with unchanged stored content proves nothing.
      ignore = true;
      await assert.rejects(first.sync(), /UNCONFIRMED_COMMENT/);
      assert.equal(status().cleanup, "pending");
      assert.equal(outcome("review"), "pending");
      assert.ok(note.body.includes(first.config.url));
      ignore = false;
      loseReply = true;
      await assert.rejects(first.sync(), /LOST_REPLY/);
      assert.equal(status().cleanup, "pending");
      loseReply = false;
      deny = true; // Readback alone must recover the committed edit.
      assert.equal((await first.sync()).cleanup, "verified");
      deny = false;
      assert.equal(outcome("review"), "released");
      assert.ok(!note.body.includes("https:"));
      const second = await publish();
      const otherRoot = join(home, platform + "-other");
      git("clone", "-q", "--local", root, otherRoot);
      const other = await register(
        {
          ...second.route.service,
          root: otherRoot,
          host: "other-" + platform + ".example.test",
          aud: randomBytes(32).toString("hex"),
        },
        journal,
      );
      t.after(() => other.stop());
      const unrelated = await other.action("publish");

      // LOCAL_SYNTHETIC: the replacement receiver sees a delayed close for the
      // previous SHA. Only a fresh provider read can authorize withdrawal.
      const db = new DatabaseSync(":memory:");
      t.after(() => db.close());
      const receiverBinding = { ...oldClose.binding, ...second.config };
      const deliver = ({ headers, body }) =>
        transaction(
          db,
          receiverBinding,
          verifyDelivery(receiverBinding, headers, body),
          second.sync,
        );
      assert.equal((await deliver(oldClose)).state, "git-tree");
      assert.equal(journal.observe(second.config).desired, "active");
      assert.ok(note.body.includes(second.config.url));
      closed = true;
      // Even after the provider state changes, identical signed bytes are a replay.
      await assert.rejects(deliver(oldClose), /REPLAY/);
      assert.equal(journal.observe(second.config).desired, "active");
      await assert.rejects(first.sync(), /STALE_GENERATION/);
      const stale = await receive(first);
      await scheduled.shift()();
      assert.equal(stale.address(), null);
      assert.equal(scheduled.length, 0);
      assert.ok(second.route.active());
      assert.ok(note.body.includes(head));
      // Editing the surrounding prose can convert the whole note to CRLF.
      const prefix = "Owner context\r\n\r\n";
      const suffix = "\r\n\r\nKeep this feedback.";
      note.body = prefix + note.body.replaceAll("\n", "\r\n") + suffix;
      rmSync(root, { recursive: true });
      const close = signedDelivery(second.config, gh ? "closed" : "close");
      const pending = await deliver(close);
      assert.equal(pending.generation, second.config.generation);
      assert.equal(journal.observe(second.config).desired, "stopped");
      assert.equal(journal.observe(first.config).cleanup, "verified");
      await assert.rejects(deliver(close), /REPLAY/);
      assert.equal(pending.access, "unknown");
      assert.equal(pending.cleanup, "pending");
      assert.ok(!note.body.includes("https:"));
      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.equal(second.route.active(), false);
      const final = await second.sync();
      assert.equal(final.access, "revoked");
      assert.equal(final.cleanup, "verified");
      assert.ok(note.body.startsWith(prefix));
      assert.ok(note.body.endsWith(suffix));
      assert.doesNotMatch(note.body, /(?<!\r)\n/);
      assert.ok(!note.body.includes(second.config.url));
      closed = false;
      const reopen = signedDelivery(second.config, gh ? "reopened" : "reopen");
      assert.equal((await deliver(reopen)).state, "suspended");
      assert.equal(second.route.active(), false);
      assert.equal(journal.observe(second.config).access, "revoked");
      const surviving = await other.action("get");
      assert.equal(surviving.state, "published");
      assert.equal(
        surviving.lifecycle.generation,
        unrelated.lifecycle.generation,
      );
      assert.equal(journal.observe(unrelated.lifecycle).desired, "active");
      assert.ok(!note.body.includes("https:"));
      assert.equal(journal.observe(live).desired, "active");
      const response = once(sentinel.stdout, "data", {
        signal: AbortSignal.timeout(3000),
      });
      sentinel.stdin.write("alive");
      assert.equal(String((await response)[0]), "alive");
      journal.requestStop(live, "stopped");
      assert.equal(journal.observe(live).resources[0].outcome, "retained");
    },
  );
