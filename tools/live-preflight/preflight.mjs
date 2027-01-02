// LOCAL_SYNTHETIC automated device-preflight: the REAL /live page (live.js) in headless mobile emulation (390x844, touch) against
// origin.mjs. Counts SERVER-side sockets (conn.log). NOT a phone, NOT Access, NOT cellular. Catches page/origin defects before a device check.
// usage: PF_PW_FROM=<package.json next to node_modules/playwright-core> node preflight.mjs      exit 0 = all PASS
import { createRequire } from "node:module"; import { spawn } from "node:child_process"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const here = path.dirname(new URL(import.meta.url).pathname), PORT = process.env.PF_PORT || "48992", URL_ = `http://127.0.0.1:${PORT}/live`;
const pwFrom = process.env.PF_PW_FROM || (console.error("set PF_PW_FROM=<path to a package.json whose node_modules has playwright-core>"), process.exit(2));
const { chromium } = createRequire(pwFrom)("playwright-core");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const results = []; let browser;
const until = async (f, ms = 8000) => { const t = Date.now() + ms; while (Date.now() < t) { if (await f()) return true; await sleep(100); } return !!(await f()); };
function mkOrigin() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-pre-")); let o = null;
  const start = () => new Promise((r, j) => { const t = setTimeout(() => j(new Error("origin start timeout")), 8000); o = spawn(process.execPath, [path.join(here, "origin.mjs"), dir], { env: { ...process.env, PF_PORT: PORT }, stdio: ["ignore", "pipe", "inherit"] }); o.stdout.once("data", () => { clearTimeout(t); r(); }); o.once("exit", () => { clearTimeout(t); o = null; j(new Error("origin exited at start (port busy?)")); }); });
  const kill = () => new Promise((r) => { if (!o || o.exitCode !== null || o.signalCode) return r(); const c = o; o = null; c.once("exit", r); c.kill("SIGKILL"); });
  const lines = () => { try { return fs.readFileSync(path.join(dir, "conn.log"), "utf8").trim().split("\n"); } catch { return []; } };
  const node = (a) => spawn(process.execPath, [path.join(here, "origin.mjs"), ...a], { stdio: "ignore" });
  return { dir, start, kill, lines, active: () => { const l = lines().at(-1); return l ? Number(l.match(/active=(\d+)/)[1]) : 0; }, opens: () => lines().filter((l) => / open /.test(l)).length,
    bump: (t) => new Promise((r) => node(["--bump", dir, t]).on("exit", r)), deny: (on) => new Promise((r) => node(["--deny", dir, on ? "on" : "off"]).on("exit", r)), clean: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const pageLog = (p) => p.evaluate(() => JSON.parse(localStorage.getItem("pf-live-ws-v1") || "[]"));
const shown = (p) => p.evaluate(() => document.getElementById("v").textContent);
async function scenario(name, fn) {
  const o = mkOrigin(); let ctx, ok = false, ev = "";
  try { await o.start(); ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }); const r = await fn(o, ctx); ok = r.ok; ev = r.ev; } catch (e) { ev = "exception " + String(e.message).slice(0, 160); }
  finally { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} [LOCAL_SYNTHETIC] ${name} :: ${ev}`); if (ctx) await ctx.close().catch(() => {}); await o.kill(); o.clean(); }
}
browser = await chromium.launch();
await scenario("load -> exactly one server socket, v0 shown", async (o, ctx) => { const p = await ctx.newPage(); await p.goto(URL_); await until(() => o.active() === 1); await sleep(1500);
  return { ok: o.active() === 1 && o.opens() === 1 && (await shown(p)) === "0", ev: `active=${o.active()} opens=${o.opens()} shown=v${await shown(p)}` }; });
await scenario("update delivery v1..v3 in order, no regress, push sent=1", async (o, ctx) => { const p = await ctx.newPage(); await p.goto(URL_); await until(() => o.active() === 1); const lat = [];
  for (const n of [1, 2, 3]) { const t = Date.now(); await o.bump("e" + n); const ok = await until(async () => (await shown(p)) === String(n), 3000); lat.push(ok ? Date.now() - t : -1); }
  const log = await pageLog(p); const vs = log.filter((l) => /^v\d+$/.test(l.e)).map((l) => l.e), sent = o.lines().filter((l) => /push v\d sent=1/.test(l)).length;
  return { ok: lat.every((x) => x > 0) && !log.some((l) => l.e === "regress") && sent === 3 && vs.join() === "v0,v1,v2,v3", ev: `latency_ms=${lat} page=${vs} push_sent_1=${sent}` }; });
await scenario("network offline -> edit while offline -> online: resumes latest, one socket", async (o, ctx) => { const p = await ctx.newPage(); await p.goto(URL_); await until(() => o.active() === 1);
  await ctx.setOffline(true); await sleep(1500); await o.bump("while-offline"); await sleep(1000); await ctx.setOffline(false); const got = await until(async () => (await shown(p)) === "1", 20000); await sleep(3000);
  return { ok: got && o.active() === 1, ev: `resumed_v1=${got} active=${o.active()} opens=${o.opens()}` }; });
await scenario("origin crash+restart while page open; edit made while down is delivered; one socket", async (o, ctx) => { const p = await ctx.newPage(); await p.goto(URL_); await until(() => o.active() === 1);
  await o.kill(); await sleep(1200); await o.bump("while-down"); await o.start(); const got = await until(async () => (await shown(p)) === "1", 20000); await sleep(2000);
  return { ok: got && o.active() === 1, ev: `delivered=${got} active=${o.active()}` }; });
await scenario("double-open: online+visibility storm during retry -> one socket (fix for founder receipt open #3)", async (o, ctx) => { const p = await ctx.newPage(); await p.goto(URL_); await until(() => o.active() === 1);
  await o.kill(); await sleep(1200); await o.start();
  for (let i = 0; i < 60; i++) { await p.evaluate(() => { window.dispatchEvent(new Event("online")); document.dispatchEvent(new Event("visibilitychange")); window.dispatchEvent(new Event("pageshow")); }); await sleep(40); } await sleep(2500);
  return { ok: o.active() === 1, ev: `server_active=${o.active()} page_opens=${(await pageLog(p)).filter((l) => l.e === "open").length}` }; });
await scenario("reload same tab -> old socket closes, one socket; second tab -> two, close it -> one", async (o, ctx) => { const p = await ctx.newPage(); await p.goto(URL_); await until(() => o.active() === 1);
  await p.reload(); await sleep(2000); const a = o.active(); const p2 = await ctx.newPage(); await p2.goto(URL_); await until(() => o.active() === 2); const b = o.active(); await p2.close(); await until(() => o.active() === 1); const c = o.active();
  return { ok: a === 1 && b === 2 && c === 1, ev: `after_reload=${a} two_tabs=${b} after_close=${c}` }; });
await scenario("revoked access (302 + refused /ws): page shows DENIED, stops retrying, no new opens", async (o, ctx) => { const p = await ctx.newPage(); await p.goto(URL_); await until(() => o.active() === 1);
  const n = o.opens(); await o.deny(true); const d = await until(async () => (await p.evaluate(() => document.getElementById("c").textContent)) === "DENIED", 15000); await sleep(8000);
  return { ok: d && o.opens() === n && o.active() === 0, ev: `denied_shown=${d} new_opens=${o.opens() - n} active=${o.active()}` }; });
await scenario("device reports its own events to /rep (device.log)", async (o, ctx) => { const p = await ctx.newPage(); await p.goto(URL_); await until(() => o.active() === 1); await o.bump("x"); await sleep(1500);
  const dl = fs.readFileSync(path.join(o.dir, "device.log"), "utf8"); return { ok: /"e":"open"/.test(dl) && /"e":"v1"/.test(dl), ev: `device.log lines=${dl.trim().split("\n").length}` }; });
await browser.close(); const n = results.filter(Boolean).length; console.log(`SUMMARY ${n}/${results.length} LOCAL_SYNTHETIC (headless mobile emulation; NOT a phone, NOT Access)`); process.exit(n === results.length ? 0 : 1);
