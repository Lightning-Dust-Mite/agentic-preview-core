// LOCAL_SYNTHETIC edge emulating what Cloudflare does AFTER Access login: terminates TLS for p-live-1.horo.run (self-signed, test only) and injects Cf-Access-Jwt-Assertion,
// then forwards to the real gateway on loopback. Modes: valid | expired | wrongemail | redirect (no session). NOT Cloudflare.
import https from "node:https"; import http from "node:http"; import net from "node:net";
export function createTlsEdge({ port, gateway, key, cert, token }) {
  const socks = new Set(); let mode = "valid"; const seen = [];
  const hdr = (req) => { const h = { ...req.headers }; delete h["cf-access-jwt-assertion"]; return h; };
  const server = https.createServer({ key, cert }, async (req, res) => {
    seen.push(req.method + " " + req.url.split("?")[0] + " " + mode);
    if (mode === "redirect") { res.writeHead(302, { location: "https://little-king-d300.cloudflareaccess.com/login" }); return res.end(); }
    const up = http.request({ host: "127.0.0.1", port: gateway, path: req.url, method: req.method, headers: { ...hdr(req), "cf-access-jwt-assertion": await token(mode) } }, (r) => { seen.push(req.method + " " + req.url.split("?")[0] + " -> " + r.statusCode); res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on("error", (e) => { seen.push(req.method + " " + req.url.split("?")[0] + " !! " + e.code); res.writeHead(502); res.end(); }); req.pipe(up);
  });
  server.on("secureConnection", (s) => { socks.add(s); s.on("close", () => socks.delete(s)); s.on("error", () => {}); });
  server.on("upgrade", async (req, cs, head) => {
    seen.push("UPGRADE " + req.url.split("?")[0] + " " + mode);
    if (mode === "redirect") { cs.end("HTTP/1.1 302 Found\r\nlocation: https://little-king-d300.cloudflareaccess.com/login\r\ncontent-length: 0\r\n\r\n"); return; }
    const t = await token(mode), us = net.connect(gateway, "127.0.0.1", () => {
      let h = `${req.method} ${req.url} HTTP/1.1\r\n`; for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i].toLowerCase() !== "cf-access-jwt-assertion") h += req.rawHeaders[i] + ": " + req.rawHeaders[i + 1] + "\r\n";
      us.write(h + "cf-access-jwt-assertion: " + t + "\r\n\r\n"); if (head.length) us.write(head); cs.pipe(us); us.pipe(cs); });
    us.on("error", () => cs.destroy()); cs.on("error", () => us.destroy()); us.on("close", () => cs.destroy()); cs.on("close", () => us.destroy());
  });
  return { seen, listen: () => new Promise((r) => server.listen(port, "127.0.0.1", r)), setMode: (m) => { mode = m; }, cut: () => { for (const s of socks) (s._parent || s).resetAndDestroy(); }, close: () => { for (const s of socks) s.destroy(); server.close(); } };
}
