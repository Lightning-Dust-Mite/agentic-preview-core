# live-preflight

Local, automated pre-checks for a live (WebSocket) preview page before a real-device check. Everything here is
**LOCAL_SYNTHETIC**: headless Chromium (mobile emulation) and WebKit against a sample origin. It is not a phone, not
Cloudflare Access and not the PeekFinch gateway; real-device, cellular and real-Access results stay NOT_VERIFIED.

- `origin.mjs` / `live.html` / `live.js`: loopback sample origin (`/live`, `/state`, `/ws`, `/rep`) and a page that reconnects
  with backoff, keeps a single socket, detects half-open sockets via heartbeat and shows a denied state on a login redirect.
  It logs server-side socket counts to `conn.log` and page-reported events to `device.log`.
- `edge.mjs`: emulated edge between browser and origin: genuine TCP reset, silent drop (half-open), and a cookie gate
  emulating expired / revoked Access sessions.
- `preflight.mjs` (8 scenarios) and `preflight2.mjs` (6 scenarios x Chromium and WebKit): assert reconnect, no duplicate
  sockets, ordered delivery, offline/restart recovery, back-forward navigation (reload path; bfcache restore is NOT_VERIFIED
  locally), refused `POST /rep` and denied state.

- `gateway-preflight.mjs` (+ `fake-access.mjs`, `tlsedge.mjs`): runs the **real** self-hosted gateway (`cli.js serve` from this repo) and
  route lifecycle against the page in Chromium, with a locally minted Access JWT (local key answers the certs fetch) and a
  self-signed TLS edge that injects the JWT like Cloudflare would. Asserts: connect, ordered delivery, `POST /rep` pass-through
  (gateway Origin check), no CSP violation, the gateway's by-design 60 s WebSocket cap followed by a clean single-socket reconnect,
  TCP reset, expired JWT, reviewer not in the allow-list, missing Access session, and route stop (socket closed; the sample page renders DENIED for the gateway's 404/410, which is a page choice, not product client behaviour).
  The Access issuer and edge are synthetic; this is not Cloudflare. It binds 127.0.0.1:48980/48981/48990 and uses the owner's
  `~/.preview-local` (a temporary config file, removed afterwards).

Run (needs `ws` from this repo's dependencies and a `playwright-core` with browsers installed; neither is added to this package):

    # PF_PW_FROM is passed to createRequire: a package.json with node_modules/playwright-core next to it
    PF_PW_FROM=/path/to/package.json node tools/live-preflight/preflight.mjs
    PF_PW_FROM=... node tools/live-preflight/preflight2.mjs [chromium|webkit]
    PF_PW_FROM=... node tools/live-preflight/gateway-preflight.mjs        # ~2.5 min

Not run by `npm test`.
