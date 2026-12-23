import net from "node:net";
import { outputMeter, selfHostedRetry, verifyViewer } from "./registry.js";
import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";

const limits = { maxPayload: 1024 * 1024, perMessageDeflate: false };
const server = new WebSocketServer({
  ...limits,
  noServer: true,
  clientTracking: false,
});
const maxHotSeconds = 15;
const hotLimits = {
  maxPayload: 65536,
  maxFragments: 128,
  maxBufferedChunks: 256,
  perMessageDeflate: false,
};
const hotServer = new WebSocketServer({
  ...hotLimits,
  noServer: true,
  clientTracking: false,
});
const occupied = new WeakSet();

// Only report device occupancy. The claim
// covers the handshake too. Never expose the request URL or a grant.
export function hotReloadStatus(route) {
  const framework = route.service.hmr;
  const manual =
    "If the page is stale and you still have access, save any form input and reload once. Stop if access is denied.";
  if (!framework) return { device: "off", nextAction: manual };
  const claimed = occupied.has(route);
  return {
    framework,
    device: claimed ? "occupied" : "idle",
    maxSeconds: maxHotSeconds,
    nextAction: claimed
      ? "Check the change in the browser. A socket can still be opening."
      : manual,
  };
}

function permittedHmr(route, req, head) {
  const h = req.headers;
  if (
    route.render ||
    !route.matchesRoot() ||
    head.length ||
    occupied.has(route) ||
    req.headersDistinct["x-preview-grant"]?.length !== 1 ||
    req.headersDistinct.origin?.length !== 1 ||
    req.headersDistinct["sec-websocket-key"]?.length !== 1 ||
    !/^[a-zA-Z0-9+/]{22}==$/.test(h["sec-websocket-key"]) ||
    h["sec-websocket-version"] !== "13"
  )
    return false;
  if (route.service.hmr === "vite")
    return (
      /^\/\?token=[A-Za-z0-9_-]{8,128}$/.test(req.url) &&
      h["sec-websocket-protocol"] === "vite-hmr"
    );
  return (
    route.service.hmr === "next" &&
    req.url === "/_next/hmr" &&
    h["sec-websocket-protocol"] === undefined
  );
}

function relay(from, to, consume, output) {
  from.on("message", (data, binary) => {
    if (
      to.readyState !== WebSocket.OPEN ||
      (consume && (!data.length || !consume(data.length))) ||
      to.bufferedAmount + data.length >
        (consume ? hotLimits.maxPayload : limits.maxPayload) ||
      (output &&
        (from.readyState !== WebSocket.OPEN || !output.take(data.length)))
    )
      return from.terminate();
    to.send(data, { binary }, (error) => {
      if (error) to.terminate();
    });
  });
  if (consume) {
    const control = (data) => {
      if (!consume(data.length)) from.terminate();
    };
    from.on("ping", control);
    from.on("pong", control);
  }
  from.on("error", () => to.terminate());
  from.on("close", () => to.terminate());
}
export async function upgrade(routes, verify, req, peer, head, managed) {
  const h = req.headers;
  const route = routes.find((r) => r.service.host === h.host);
  if (
    !route?.active() ||
    req.method !== "GET" ||
    req.headersDistinct.host?.length !== 1 ||
    (managed
      ? !permittedHmr(route, req, head)
      : !route.service.websocketPath ||
        req.url !== route.service.websocketPath) ||
    h.origin !== "https://" + h.host ||
    h.upgrade?.toLowerCase() !== "websocket" ||
    h["content-length"] ||
    h["transfer-encoding"] ||
    !["vite-hmr", undefined].includes(h["sec-websocket-protocol"])
  )
    return peer.destroy();
  const epoch = route.epoch();
  let until, reviewer, consume, current;
  if (managed) {
    // Claim before redemption so parallel handshakes cannot share a route.
    occupied.add(route);
    peer.once("close", () => occupied.delete(route));
    // The wire handshake is GET. Its signed capability is never a GET grant.
    const grant = await managed(h["x-preview-grant"], {
      method: "WEBSOCKET",
      url: req.url,
      headers: h,
    });
    until = grant.until;
    current = grant.current;
    if (
      !Number.isSafeInteger(until) ||
      until > Date.now() + maxHotSeconds * 1000 ||
      grant.budget !== hotLimits.maxPayload
    )
      return peer.destroy();
    let left = grant.budget,
      messages = 128;
    consume = (length) =>
      !peer.destroyed &&
      route.epoch() === epoch &&
      route.active() &&
      route.matchesRoot() &&
      Date.now() < until &&
      --messages >= 0 &&
      (left -= length) >= 0;
  } else {
    ({ until, reviewer } = await verifyViewer(
      verify,
      h["cf-access-jwt-assertion"],
      route,
    ));
  }
  if (
    peer.destroyed ||
    epoch !== route.epoch() ||
    !route.active() ||
    until <= Date.now()
  )
    return peer.destroy();
  const output = managed ? undefined : outputMeter(route, reviewer);
  if (output && !output.fits(1))
    return peer.end(
      "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nCache-Control: no-store\r\nX-Preview-Error: output_limit\r\nContent-Length: 0\r\n\r\n",
      () => peer.destroy(),
    );
  const retry =
    !managed &&
    selfHostedRetry(route, performance.now(), peer, { peer, reviewer });
  if (retry)
    return peer.end(
      "HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nCache-Control: no-store\r\n" +
        "Retry-After: " +
        retry +
        "\r\nContent-Length: 0\r\n\r\n",
      () => peer.destroy(),
    );
  if (route.connections.size >= 32) return peer.destroy();
  route.connections.add(peer);
  const { port } = route.service;
  const socket = net.connect({ host: "127.0.0.1", port });
  const timer = setTimeout(
    () => peer.destroy(),
    Math.min(60000, until - Date.now()),
  );
  peer.on("error", () => socket.destroy());
  peer.once("close", () => {
    clearTimeout(timer);
    route.connections.delete(peer);
    socket.destroy();
  });
  socket.on("error", () => peer.destroy());
  await once(socket, "connect");
  if (
    !(await route.owned()) ||
    epoch !== route.epoch() ||
    !route.active() ||
    (current && !current()) ||
    peer.destroyed ||
    until <= Date.now()
  )
    return peer.destroy();
  const upstream = new WebSocket(
    "ws://127.0.0.1:" + port + req.url,
    h["sec-websocket-protocol"] ? [h["sec-websocket-protocol"]] : [],
    {
      ...(managed
        ? { ...hotLimits, origin: "http://127.0.0.1:" + port }
        : limits),
      handshakeTimeout: 3000,
      createConnection: () => socket,
    },
  );
  upstream.on("error", () => peer.destroy());
  // Register synchronously so a framework's first frame is never lost
  // when it arrives in the same packet as the handshake.
  upstream.once("open", () => {
    if (
      peer.destroyed ||
      epoch !== route.epoch() ||
      !route.active() ||
      (current && !current()) ||
      until <= Date.now()
    )
      return peer.destroy();
    try {
      (managed ? hotServer : server).handleUpgrade(
        req,
        peer,
        head,
        (client) => {
          relay(upstream, client, consume, output);
          relay(client, upstream, consume);
        },
      );
    } catch {
      peer.destroy();
    }
  });
}
