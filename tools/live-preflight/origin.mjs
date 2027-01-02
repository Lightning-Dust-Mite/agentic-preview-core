// Sample live origin for the p-live-1 route proof. Loopback only (127.0.0.1:48980). NOT the PeekFinch connector.
// Access (edge) is the only auth gate in the real run; this origin holds no secrets and no credentials.
// usage: node origin.mjs STATE_DIR      bump: node origin.mjs --bump STATE_DIR "text"      drop all sockets (induce reconnect): node origin.mjs --drop STATE_DIR
// env: PF_PORT (default 48980), PF_CORE (optional dir holding node_modules/ws; default: normal resolution)
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const cmd = ["--bump", "--drop", "--deny"].includes(process.argv[2]) ? process.argv[2] : null;
const dir = cmd ? process.argv[3] : process.argv[2];
if (cmd) {
  const f = path.join(dir, "ctl.json"); let c = { n: 0, drop: 0 }; try { c = { ...c, ...JSON.parse(fs.readFileSync(f, "utf8")) }; } catch {}
  if (cmd === "--bump") { c.n++; c.text = process.argv[4] || "edit"; } else if (cmd === "--deny") c.deny = process.argv[4] === "on"; else c.drop++; // --deny on|off: emulate revoked access (302 on HTTP, refuse /ws) for tests
  fs.writeFileSync(f, JSON.stringify({ ...c, at: Date.now() })); process.exit(0);
}
const { WebSocketServer } = createRequire(process.env.PF_CORE ? process.env.PF_CORE + "/" : import.meta.url)("ws");
const PORT = Number(process.env.PF_PORT || 48980); let state = { version: 0, text: "init", pushed_ms: Date.now() };
const sockets = new Set(); let lastN = 0, lastDrop = 0, deny = false;
const page = fs.readFileSync(new URL("./live.html", import.meta.url), "utf8");
const js = fs.readFileSync(new URL("./live.js", import.meta.url), "utf8");
const csp = process.env.PF_CSP ? { "content-security-policy": process.env.PF_CSP } : {}; // test-only: emulate the gateway CSP
const server = http.createServer((req, res) => {
  const w = res.writeHead.bind(res); res.writeHead = (c, h) => w(c, { ...csp, ...h });
  const p = req.url.split("?")[0];
  if (deny && p !== "/rep") { res.writeHead(302, { location: "https://denied.cloudflareaccess.com/login" }); return res.end(); }
  if (p === "/" || p === "/live") { res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); return res.end(page); }
  if (p === "/live.js") { res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" }); return res.end(js); }
  if (p === "/state") { res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); return res.end(JSON.stringify(state)); }
  if (p === "/rep" && req.method === "POST") { // device-side evidence: the page reports its own events; capped, never trusted for access decisions
    let b = ""; req.on("data", (d) => { if (b.length < 400) b += d; });
    req.on("end", () => { try { const f = path.join(dir, "device.log"); if (!fs.existsSync(f) || fs.statSync(f).size < 65536) fs.appendFileSync(f, new Date().toISOString() + " " + b.replace(/[\r\n]+/g, " ").slice(0, 300) + "\n"); } catch {} res.writeHead(204); res.end(); });
    return;
  }
  res.writeHead(404); res.end();
});
const clog = (e) => { try { fs.appendFileSync(path.join(dir, "conn.log"), new Date().toISOString() + " " + e + " active=" + sockets.size + "\n"); } catch {} }; // server-side evidence of socket counts
const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
server.on("upgrade", (req, sock, head) => {
  if (deny || req.url.split("?")[0] !== "/ws") { sock.destroy(); return; }
  wss.handleUpgrade(req, sock, head, (ws) => { sockets.add(ws); ws.isAlive = true; ws.on("pong", () => { ws.isAlive = true; }); clog("open"); ws.on("close", (c) => { sockets.delete(ws); clog("close " + c); }); ws.on("error", () => {});
    ws.send(JSON.stringify({ type: "state", ...state }));
    ws.on("message", (m) => { try { const j = JSON.parse(m); if (j.echo !== undefined) ws.send(JSON.stringify({ type: "echo", echo: String(j.echo).slice(0, 64) })); } catch {} }); });
});
const HB = Number(process.env.PF_HB_MS || 5000); // heartbeat: app-level frame for the page + ws ping/pong so half-open sockets are reaped server-side
setInterval(() => { for (const ws of sockets) { if (!ws.isAlive) { clog("reap-dead"); ws.terminate(); continue; } ws.isAlive = false; try { ws.ping(); ws.send(JSON.stringify({ type: "hb", ms: HB })); } catch {} } }, HB).unref();
fs.mkdirSync(dir, { recursive: true }); const ctl = path.join(dir, "ctl.json"), stf = path.join(dir, "state.json");
try { const o = JSON.parse(fs.readFileSync(stf, "utf8")); state = o.state; lastN = o.lastN; } catch {} // resume version across origin restarts
const apply = () => { try { const c = JSON.parse(fs.readFileSync(ctl, "utf8")); if (!!c.deny !== deny) { deny = !!c.deny; clog("deny=" + deny); if (deny) for (const ws of sockets) ws.terminate(); } if (c.drop > lastDrop) { lastDrop = c.drop; clog("drop-requested"); for (const ws of sockets) ws.terminate(); }
  if (c.n > lastN) { lastN = c.n; state.version++; state.text = String(c.text).slice(0, 200); state.pushed_ms = Date.now();
  fs.writeFileSync(stf, JSON.stringify({ state, lastN })); for (const ws of sockets) ws.send(JSON.stringify({ type: "state", ...state })); clog("push v" + state.version + " sent=" + sockets.size); } } catch {} };
apply(); // an edit made while the origin was down is applied at start
fs.watchFile(ctl, { interval: 100 }, apply);
server.listen(PORT, "127.0.0.1", () => console.log("origin up 127.0.0.1:" + PORT));
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => process.exit(0));
