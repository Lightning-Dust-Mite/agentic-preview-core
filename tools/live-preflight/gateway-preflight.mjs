// LOCAL_SYNTHETIC: the REAL PeekFinch self-hosted gateway (cli.js serve, core main) + real route lifecycle, driven by the real /live page in Chromium.
// Synthetic parts: Access issuer (local RSA key answers the certs fetch via fake-access.mjs), edge (tlsedge.mjs injects the JWT like Cloudflare would, self-signed TLS), network.
// NOT Cloudflare, NOT a phone. usage: PF_CORE=<core checkout with node_modules> PF_PW_FROM=<package.json next to playwright-core> node gateway-preflight.mjs
import { createRequire } from "node:module"; import { spawn, spawnSync } from "node:child_process"; import { pathToFileURL } from "node:url"; import crypto from "node:crypto"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { createTlsEdge } from "./tlsedge.mjs";
const here = path.dirname(new URL(import.meta.url).pathname), core = process.env.PF_CORE || path.resolve(here, "../.."), HOST = "p-live-1.horo.run", SLOT = "p-live-1";
const GW = 48980, OP = 48981, EP = 48990, TEAM = "little-king-d300", iss = `https://${TEAM}.cloudflareaccess.com`;
const pw = createRequire(process.env.PF_PW_FROM || (console.error("set PF_PW_FROM=<package.json next to node_modules/playwright-core>"), process.exit(2)))("playwright-core");
const jose = await import(pathToFileURL(path.join(core, "node_modules/jose/dist/webapi/index.js")).href);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), res = [], kids = [];
const until = async (f, ms = 15000) => { const t = Date.now() + ms; while (Date.now() < t) { if (await f()) return true; await sleep(150); } return !!(await f()); };
const work = fs.mkdtempSync(path.join(os.tmpdir(), "pf-gwpre-")); fs.chmodSync(work, 0o700);
const state = path.join(work, "state"), app = path.join(work, "app"); for (const d of [state, app]) fs.mkdirSync(d, { recursive: true });
for (const f of ["origin.mjs", "live.html", "live.js"]) fs.copyFileSync(path.join(here, f), path.join(app, f)); fs.symlinkSync(path.join(core, "node_modules"), path.join(app, "node_modules"));
const home = path.join(os.homedir(), ".preview-local"); fs.mkdirSync(path.join(home, "cloudflare"), { recursive: true }); fs.chmodSync(home, 0o700);
const cfg = path.join(home, "cloudflare", "connector-gwpreflight.json"); let published = false, edge;
const spawnKid = (args, cwd, env = {}) => { const c = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] }); c.out = ""; c.stdout.on("data", (d) => (c.out += d)); c.stderr.on("data", (d) => (c.out += d)); kids.push(c); return c; };
const cli = (...a) => spawnSync(process.execPath, [path.join(core, "cli.js"), ...a], { cwd: app, encoding: "utf8", timeout: 30000 });
const lines = (f) => { try { return fs.readFileSync(path.join(state, f), "utf8").trim().split("\n").filter(Boolean); } catch { return []; } };
const active = () => { const l = lines("conn.log").at(-1); return l ? Number(l.match(/active=(\d+)/)[1]) : 0; }, opens = () => lines("conn.log").filter((l) => / open /.test(l));
const bump = (t) => new Promise((r) => spawn(process.execPath, [path.join(app, "origin.mjs"), "--bump", state, t], { stdio: "ignore" }).on("exit", r));
const shown = (p) => p.evaluate(() => document.getElementById("v").textContent), conn = (p) => p.evaluate(() => document.getElementById("c").textContent);
async function cleanup() {
  if (published) { cli("stop", SLOT); published = false; } if (edge) edge.close(); for (const c of kids) { try { c.kill("SIGTERM"); } catch {} } await sleep(800); for (const c of kids) { try { if (c.exitCode === null) c.kill("SIGKILL"); } catch {} }
  fs.rmSync(cfg, { force: true }); fs.rmSync(work, { recursive: true, force: true });
  const busy = [GW, OP, EP].filter((p) => spawnSync("lsof", ["-nP", `-iTCP:${p}`, "-sTCP:LISTEN"], { encoding: "utf8" }).stdout.trim()); console.log(`${busy.length ? "FAIL" : "PASS"} teardown ports free + config/tmp removed ${busy}`); return !busy.length;
}
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, async () => { await cleanup(); process.exit(130); }); // never orphan the gateway, ports or the temp connector config
let okAll = false;
try {
  const { publicKey, privateKey } = await jose.generateKeyPair("RS256", { extractable: true }), jwk = { ...(await jose.exportJWK(publicKey)), kid: "pf-test", alg: "RS256", use: "sig" };
  fs.writeFileSync(path.join(work, "jwks.json"), JSON.stringify({ keys: [jwk] }));
  const aud = crypto.randomBytes(32).toString("hex"), email = "owner@example.test", now = Math.floor(Date.now() / 1000);
  const token = async (mode) => { const t = new jose.SignJWT({ email: mode === "wrongemail" ? "intruder@example.test" : email }).setProtectedHeader({ alg: "RS256", kid: "pf-test" }).setIssuer(iss).setAudience(aud).setSubject("synthetic-sub");
    return mode === "expired" ? t.setIssuedAt(now - 7200).setExpirationTime(now - 3600).sign(privateKey) : t.setIssuedAt().setExpirationTime("30m").sign(privateKey); };
  const ssl = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", path.join(work, "k.pem"), "-out", path.join(work, "c.pem"), "-subj", `/CN=${HOST}`, "-addext", `subjectAltName=DNS:${HOST}`, "-days", "1"], { stdio: "ignore" }); if (ssl.status) throw new Error("openssl failed");
  const org = spawnKid([path.join(app, "origin.mjs"), state], app, { PF_PORT: String(OP), PF_CORE: core, PF_HB_MS: "1000" }); await until(() => /origin up/.test(org.out), 8000) || (() => { throw new Error("origin start"); })();
  fs.writeFileSync(cfg, JSON.stringify({ team: TEAM, listen: GW, services: [{ name: SLOT, host: HOST, aud, reviewers: [email], root: fs.realpathSync(app), seconds: 1800, port: OP, pid: org.pid, websocketPath: "/ws", requestLimits: { concurrency: 8, webSockets: 4, perMinute: 600, burst: 60 } }] }), { mode: 0o600, flag: "wx" });
  const gw = spawnKid(["--import", path.join(here, "fake-access.mjs"), path.join(core, "cli.js"), "serve", cfg], core, { PF_JWKS_FILE: path.join(work, "jwks.json") }); if (!(await until(() => /"connector":"ready"/.test(gw.out), 30000))) throw new Error("gateway not ready");
  const pub = cli("publish", SLOT); if (pub.status || !/"state":"published"/.test(pub.stdout)) throw new Error("publish failed: " + pub.stdout.slice(0, 120)); published = true;
  edge = createTlsEdge({ port: EP, gateway: GW, key: fs.readFileSync(path.join(work, "k.pem")), cert: fs.readFileSync(path.join(work, "c.pem")), token }); await edge.listen();
  const br = await pw.chromium.launch({ args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1:${EP}`] });
  const mk = async () => { const ctx = await br.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true }); const p = await ctx.newPage(); const cons = []; p.on("console", (m) => cons.push(m.text())); return { ctx, p, cons }; };
  const rec = (ok, name, ev) => { res.push(ok); console.log(`${ok ? "PASS" : "FAIL"} [LOCAL_SYNTHETIC real-gateway chromium] ${name} :: ${ev}`); };
  const url = `https://${HOST}/live`;
  // 1 session through the real gateway: connect, CSP clean, delivery, device POST /rep passthrough, gateway 60 s socket cap + clean reconnect
  { const { ctx, p, cons } = await mk(); edge.setMode("valid"); await p.goto(url); const c = await until(() => active() === 1, 15000); const t0 = Date.now();
    for (const n of [1, 2, 3]) { await bump("e" + n); await until(async () => (await shown(p)) === String(n), 4000); }
    await until(() => /"e":"v3"/.test(lines("device.log").join("\n")), 6000); const dl = lines("device.log").join("\n"), csp = cons.filter((m) => /Content Security Policy|Refused to/i.test(m));
    rec(c && (await shown(p)) === "3" && /"e":"v3"/.test(dl) && !csp.length, "connect + v1-v3 + POST /rep via gateway (Origin check passes) + no CSP violation", `active=${active()} shown=v${await shown(p)} device_log_has_v3=${/"e":"v3"/.test(dl)} csp_violations=${csp.length} rep=${edge.seen.filter((x) => x.includes("/rep")).slice(0, 12).join(" | ")}`);
    const n0 = opens().length; const closed = await until(() => lines("conn.log").some((l, i) => i > 0 && / close /.test(l) && Date.parse(l.split(" ")[0]) > t0 - 2000), 80000), life = Math.round((Date.now() - t0) / 1000);
    const re = await until(() => opens().length > n0, 20000); await sleep(3000);
    rec(closed && life >= 50 && life <= 64 && re && active() === 1 && (await conn(p)) !== "DENIED", "gateway caps each WebSocket at <=60 s by design; page reconnects, one socket", `closed=${closed} observed_lifetime_s~${life} reconnected=${re} active=${active()} state=${await conn(p)}`); await ctx.close(); }
  await sleep(2000);
  // 2 genuine TCP cut between browser and edge
  { const { ctx, p } = await mk(); edge.setMode("valid"); await p.goto(url); await until(() => active() === 1); const n0 = opens().length; edge.cut(); const re = await until(() => opens().length > n0, 20000); await sleep(3000);
    rec(re && active() === 1, "TCP RST through the real gateway: reconnect, one socket", `reconnected=${re} active=${active()}`); await ctx.close(); }
  await sleep(2000);
  // 3/4 expired JWT and wrong reviewer: established session, then credential becomes invalid -> gateway 403 -> page DENIED, no reopen
  for (const [mode, label] of [["expired", "expired Access JWT"], ["wrongemail", "reviewer not in allow-list"]]) {
    const { ctx, p } = await mk(); edge.setMode("valid"); await p.goto(url); await until(() => active() === 1); const n0 = opens().length, s0 = edge.seen.length; edge.setMode(mode); edge.cut();
    const d = await until(async () => (await conn(p)) === "DENIED", 20000); await sleep(4000); const r403 = edge.seen.slice(s0).some((x) => /\/state -> 403$/.test(x)); rec(d && r403 && opens().length === n0, `${label}: real gateway answers 403, page shows DENIED, no reopen`, `denied=${d} gateway_403_seen=${r403} new_opens=${opens().length - n0}`); await ctx.close(); edge.setMode("valid"); await sleep(1500); }
  // 5 no Access session (edge redirect): DENIED, no reopen
  { const { ctx, p } = await mk(); edge.setMode("valid"); await p.goto(url); await until(() => active() === 1); const n0 = opens().length; edge.setMode("redirect"); edge.cut(); const d = await until(async () => (await conn(p)) === "DENIED", 20000); await sleep(3000);
    rec(d && opens().length === n0, "Access redirect (session gone): DENIED, no reopen", `denied=${d} new_opens=${opens().length - n0}`); await ctx.close(); edge.setMode("valid"); await sleep(1500); }
  // 6 route stop (revocation of the route): live socket closed, page shows DENIED (stopped route answers 404), no reopen
  { const { ctx, p } = await mk(); edge.setMode("valid"); await p.goto(url); await until(() => active() === 1); const n0 = opens().length; const st = cli("stop", SLOT); published = false;
    const closed = await until(() => active() === 0, 15000), d = await until(async () => (await conn(p)) === "DENIED", 25000); await sleep(3000);
    rec(/"state":"stopped"/.test(st.stdout) && closed && d && opens().length === n0, "route stop: live socket closed <=15 s, page DENIED, no reopen", `stopped=${/"state":"stopped"/.test(st.stdout)} socket_closed=${closed} denied=${d} new_opens=${opens().length - n0}`); await ctx.close(); }
  await br.close(); okAll = res.every(Boolean);
} catch (e) { console.log("FAIL runner :: " + String(e.message).slice(0, 200)); res.push(false); }
const clean = await cleanup(); const n = res.filter(Boolean).length; console.log(`SUMMARY ${n}/${res.length} LOCAL_SYNTHETIC (real gateway code; fake Access issuer + edge; NOT Cloudflare, NOT a phone)`); process.exit(okAll && clean ? 0 : 1);
