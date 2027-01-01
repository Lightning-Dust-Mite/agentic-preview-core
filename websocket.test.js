import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { once } from "node:events";
import ws from "ws/package.json" with { type: "json" };
import { WebSocket, WebSocketServer } from "ws";
import { register } from "./registry.js";
import { gateway } from "./gateway.js";

test("ws is patched and both WebSocket modes bound payloads without compression", () => {
  const [major, minor, patch] = ws.version.split(".").map(Number);
  assert.ok(
    major > 8 || (major === 8 && (minor > 23 || (minor === 23 && patch >= 4))),
    ws.version,
  );
  const source = readFileSync(
    new URL("./websocket.js", import.meta.url),
    "utf8",
  );
  const modes = source.match(/const (?:limits|hotLimits) = \{[^}]*\}/g);
  assert.equal(modes?.length, 2);
  for (const mode of modes) {
    assert.match(mode, /\bperMessageDeflate:\s*false\b/);
    assert.match(mode, /\bmaxPayload:\s*[1-9]\d*\b/);
  }
});

test(
  "opt-in same-origin WS echo and live disconnect on revoke",
  { timeout: 8000 },
  async (t) => {
    const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(upstream, "listening");
    t.after(() => upstream.close());
    upstream.on("connection", (ws, req) => {
      assert.equal(req.headers.cookie, undefined);
      ws.on("message", (msg) => ws.send(msg));
    });
    const host = "preview.example.org";
    const route = await register({
      name: "app",
      host,
      websocketPath: "/events",
      port: upstream.address().port,
      pid: process.pid,
      root: process.cwd(),
      seconds: 60,
      reviewers: ["test@example.org"],
    });
    await route.action("publish");
    const proxy = gateway([route], async (token) => {
      if (token !== "allowed") throw Error();
      return Date.now() + 30000;
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    t.after(() => {
      route.stop();
      proxy.close();
    });
    function connect(token, origin = "https://" + host) {
      return new WebSocket(
        "ws://127.0.0.1:" + proxy.address().port + "/events",
        {
          origin,
          headers: { host, cookie: "secret", "cf-access-jwt-assertion": token },
        },
      );
    }
    await assert.rejects(once(connect("denied"), "open"));
    await assert.rejects(
      once(connect("allowed", "https://elsewhere.example.org"), "open"),
    );
    const client = connect("allowed");
    await once(client, "open");
    client.send("change");
    assert.equal(String((await once(client, "message"))[0]), "change");
    const closed = once(client, "close");
    route.restrict([]);
    await closed;
  },
);
