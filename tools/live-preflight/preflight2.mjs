// LOCAL_SYNTHETIC device-preflight part 2: TCP cut / half-open drop / hide-show / bfcache / Access-cookie expiry+revocation, on Chromium (mobile emulation) AND WebKit (Safari engine).
// NOT a phone, NOT real Access, NOT the real gateway. Real-device rows stay NOT_VERIFIED. usage: PF_PW_FROM=<package.json next to node_modules/playwright-core> node preflight2.mjs [chromium|webkit]
import { createRequire } from "node:module"; import { spawn } from "node:child_process"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { createEdge, COOKIE } from "./edge.mjs";
const here = path.dirname(new URL(import.meta.url).pathname), OP = 48994, EP = 48995, BASE = `http://127.0.0.1:${EP}`;
const pw = createRequire(process.env.PF_PW_FROM || (console.error("set PF_PW_FROM=<path to a package.json whose node_modules has playwright-core>"), process.exit(2)))("playwright-core");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), res = [];
const until = async (f, ms = 15000) => { const t = Date.now() + ms; while (Date.now() < t) { if (await f()) return true; await sleep(100); } return !!(await f()); };
async function scenario(eng, name, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-p2-")); let o = spawn(process.execPath, [path.join(here, "origin.mjs"), dir], { env: { ...process.env, PF_PORT: String(OP), PF_HB_MS: "1000" }, stdio: ["ignore", "pipe", "inherit"] });
  let edge, br; try {
  await new Promise((r, j) => { const t = setTimeout(() => j(new Error("origin start timeout")), 8000); o.stdout.once("data", () => { clearTimeout(t); r(); }); o.once("exit", () => { clearTimeout(t); j(new Error("origin exited at start (port busy?)")); }); });
  edge = createEdge({ port: EP, target: OP }); await edge.listen();
  br = await pw[eng].launch(); const ctx = await br.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await ctx.addCookies([{ name: "CF_Authorization", value: COOKIE.split("=")[1], url: BASE }]);
  const lines = (f) => { try { return fs.readFileSync(path.join(dir, f), "utf8").trim().split("\n").filter(Boolean); } catch { return []; } };
  const H = { dir, edge, ctx, lines, active: () => { const l = lines("conn.log").at(-1); return l ? Number(l.match(/active=(\d+)/)[1]) : 0; }, opens: () => lines("conn.log").filter((l) => / open /.test(l)).length,
    bump: (t) => new Promise((r) => spawn(process.execPath, [path.join(here, "origin.mjs"), "--bump", dir, t], { stdio: "ignore" }).on("exit", r)),
    log: (p) => p.evaluate(() => JSON.parse(localStorage.getItem("pf-live-ws-v1") || "[]")), shown: (p) => p.evaluate(() => document.getElementById("v").textContent),
    conn: (p) => p.evaluate(() => document.getElementById("c").textContent) }; let ok = false, ev = "";
  try { ({ ok, ev } = await fn(H)); } catch (e) { ev = "exception " + String(e.message).slice(0, 200); }
  res.push(ok); console.log(`${ok ? "PASS" : "FAIL"} [LOCAL_SYNTHETIC ${eng}] ${name} :: ${ev}`);
  } catch (e) { res.push(false); console.log(`FAIL [LOCAL_SYNTHETIC ${eng}] ${name} :: setup ${String(e.message).slice(0, 160)}`); } finally {
    if (br) await br.close().catch(() => {}); if (edge) edge.close(); o.kill("SIGKILL"); await sleep(300); fs.rmSync(dir, { recursive: true, force: true }); }
}
const S = [
 ["TCP RST cut -> reconnect, exactly one server socket", async (H) => { const p = await H.ctx.newPage(); await p.goto(BASE + "/live"); await until(() => H.active() === 1); const n = H.opens(); H.edge.cut();
   const re = await until(() => H.opens() > n); await sleep(3000); return { ok: re && H.active() === 1, ev: `reconnected=${re} opens=${H.opens()} active=${H.active()}` }; }],
 ["silent drop (half-open) -> page detects stale, reconnects, edit made during outage delivered, no duplicate", async (H) => { const p = await H.ctx.newPage(); await p.goto(BASE + "/live"); await until(() => H.active() === 1); await sleep(1500);
   H.edge.blackhole(true); await H.bump("during-outage"); const st = await until(async () => (await H.log(p)).some((l) => l.e === "stale"), 15000); H.edge.blackhole(false);
   const got = await until(async () => (await H.shown(p)) === "1", 20000); await sleep(4000); return { ok: st && got && H.active() === 1, ev: `stale_detected=${st} delivered_v1=${got} server_active=${H.active()} reaped=${H.lines("conn.log").filter((l) => /reap-dead/.test(l)).length}` }; }],
 ["cut while page hidden, then shown -> recovers, one socket (wake handler not isolated: the page also retries by itself)", async (H) => { const p = await H.ctx.newPage(); await p.goto(BASE + "/live"); await until(() => H.active() === 1);
   await p.evaluate(() => { Object.defineProperty(document, "hidden", { value: true, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); }); H.edge.cut(); await sleep(300);
   await p.evaluate(() => { Object.defineProperty(document, "hidden", { value: false, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); }); await until(() => H.active() === 1); await sleep(2500);
   return { ok: H.active() === 1 && H.opens() >= 2, ev: `opens=${H.opens()} active=${H.active()} (hidden flag emulated; real iOS suspend NOT_VERIFIED)` }; }],
 ["back-forward navigation: away, edit, back -> current version, one socket (reload path; bfcache restore NOT exercised unless pageshow_persisted=true)", async (H) => { const p = await H.ctx.newPage(); await p.goto(BASE + "/live"); await until(() => H.active() === 1);
   await p.evaluate(() => { window.__pageshows = []; window.addEventListener("pageshow", (e) => window.__pageshows.push(e.persisted)); }); await p.goto(BASE + "/nothing-here"); await sleep(1500); await H.bump("while-away");
   await p.goBack(); const got = await until(async () => (await H.shown(p)) === "1", 15000); await sleep(3000); const ps = await p.evaluate(() => window.__pageshows || "reloaded").catch(() => "n/a");
   return { ok: got && H.active() === 1, ev: `current_v1=${got} active=${H.active()} pageshow_persisted=${JSON.stringify(ps)} (restored-from-bfcache=${JSON.stringify(ps).includes("true")})` }; }],
 ["Access cookie EXPIRED: new WS + POST /rep refused at edge, page shows re-auth (DENIED), no reopen, device.log frozen", async (H) => { const p = await H.ctx.newPage(); await p.goto(BASE + "/live"); await until(() => H.active() === 1); await sleep(1000);
   const n = H.opens(), dl = H.lines("device.log").length; H.edge.setAuth("expired"); H.edge.cut(); const d = await until(async () => (await H.conn(p)) === "DENIED", 15000); await sleep(4000);
   const ref = H.edge.refused, post = ref.filter((r) => r === "POST /rep").length, up = ref.filter((r) => r.startsWith("UPGRADE")).length, pr = ref.filter((r) => r === "GET /state").length; // denial is detected by the /state probe before any new upgrade is attempted
   return { ok: d && H.opens() === n && H.lines("device.log").length === dl && pr + up > 0 && post > 0, ev: `denied_shown=${d} new_opens=${H.opens() - n} refused_state_probe=${pr} refused_upgrade=${up} refused_POST_rep=${post} device_log_growth=${H.lines("device.log").length - dl}` }; }],
 ["Access session REVOKED mid-connection: socket killed, POST /rep refused, page DENIED, no reopen", async (H) => { const p = await H.ctx.newPage(); await p.goto(BASE + "/live"); await until(() => H.active() === 1); await sleep(1000);
   const n = H.opens(), dl = H.lines("device.log").length; H.edge.setAuth("revoked"); const d = await until(async () => (await H.conn(p)) === "DENIED", 15000); await sleep(4000);
   const post = H.edge.refused.filter((r) => r === "POST /rep").length;
   return { ok: d && H.opens() === n && H.active() === 0 && H.lines("device.log").length === dl && post > 0, ev: `denied_shown=${d} new_opens=${H.opens() - n} active=${H.active()} refused_POST_rep=${post} device_log_growth=${H.lines("device.log").length - dl}` }; }],
];
for (const eng of process.argv[2] ? [process.argv[2]] : ["chromium", "webkit"]) for (const [n, f] of S) await scenario(eng, n, f);
const n = res.filter(Boolean).length; console.log(`SUMMARY ${n}/${res.length} LOCAL_SYNTHETIC (emulated edge; NOT a phone, NOT Access, NOT the gateway)`); process.exit(n === res.length ? 0 : 1);
