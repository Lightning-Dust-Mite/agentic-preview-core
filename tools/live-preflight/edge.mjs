// LOCAL_SYNTHETIC edge emulator between a browser and origin.mjs. NOT Cloudflare Access and NOT the PeekFinch gateway.
// Provides: genuine TCP cut (RST), silent drop (black hole: half-open), and a cookie gate emulating Access (valid / expired / revoked).
import http from "node:http"; import net from "node:net";
export const COOKIE = "CF_Authorization=tok-valid", LOGIN = "https://synthetic.cloudflareaccess.com/login";
export function createEdge({ port, target }) {
  const socks = new Set(), refused = []; let auth = "valid", black = false;
  const ok = (req) => auth === "valid" && (req.headers.cookie || "").includes(COOKIE);
  const server = http.createServer((req, res) => {
    if (!ok(req)) { refused.push(req.method + " " + req.url.split("?")[0]); res.writeHead(302, { location: LOGIN }); return res.end(); }
    const up = http.request({ host: "127.0.0.1", port: target, path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on("error", () => { res.writeHead(502); res.end(); }); req.pipe(up);
  });
  server.on("connection", (s) => { socks.add(s); s.on("close", () => socks.delete(s)); s.on("error", () => {}); });
  server.on("upgrade", (req, cs, head) => {
    if (!ok(req)) { refused.push("UPGRADE " + req.url.split("?")[0]); cs.end(`HTTP/1.1 302 Found\r\nlocation: ${LOGIN}\r\ncontent-length: 0\r\n\r\n`); return; }
    const us = net.connect(target, "127.0.0.1", () => {
      let h = `${req.method} ${req.url} HTTP/1.1\r\n`; for (let i = 0; i < req.rawHeaders.length; i += 2) h += req.rawHeaders[i] + ": " + req.rawHeaders[i + 1] + "\r\n";
      us.write(h + "\r\n"); if (head.length) us.write(head);
      cs.on("data", (d) => { if (!black) us.write(d); }); us.on("data", (d) => { if (!black) cs.write(d); });
    });
    us.on("error", () => cs.destroy()); cs.on("error", () => us.destroy());
    us.on("close", () => { if (!black) cs.destroy(); }); cs.on("close", () => us.destroy()); // black hole: keep the client side half-open, like a silent NAT/radio drop
  });
  return { refused, listen: () => new Promise((r) => server.listen(port, "127.0.0.1", r)),
    cut: () => { for (const s of socks) s.resetAndDestroy(); },                       // genuine TCP RST to the client
    blackhole: (on) => { black = on; },
    setAuth: (a) => { auth = a; if (a === "revoked") for (const s of socks) s.resetAndDestroy(); }, // expired: established sockets survive; revoked: session killed
    close: () => { for (const s of socks) s.destroy(); server.close(); } };
}
