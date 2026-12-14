import net from "node:net";
import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";

const limits = { maxPayload: 1024 * 1024, perMessageDeflate: false };
const server = new WebSocketServer({
  ...limits,
  noServer: true,
  clientTracking: false,
});
function relay(from, to) {
  from.on("message", (data, binary) => {
    if (
      to.readyState !== WebSocket.OPEN ||
      to.bufferedAmount + data.length > limits.maxPayload
    )
      return from.terminate();
    to.send(data, { binary }, (error) => {
      if (error) to.terminate();
    });
  });
  from.on("error", () => to.terminate());
  from.on("close", () => to.terminate());
}
export async function upgrade(routes, verify, req, peer, head) {
  const h = req.headers;
  const route = routes.find((r) => r.service.host === h.host);
  if (
    !route?.active() ||
    req.method !== "GET" ||
    req.headersDistinct.host?.length !== 1 ||
    !route.service.websocketPath ||
    req.url !== route.service.websocketPath ||
    h.origin !== "https://" + h.host ||
    h.upgrade?.toLowerCase() !== "websocket" ||
    h["content-length"] ||
    h["transfer-encoding"] ||
    !["vite-hmr", undefined].includes(h["sec-websocket-protocol"])
  )
    return peer.destroy();
  const epoch = route.epoch();
  const until = await verify(
    h["cf-access-jwt-assertion"],
    route.service,
    route.issuedAfter(),
  );
  if (
    peer.destroyed ||
    epoch !== route.epoch() ||
    !route.active() ||
    until <= Date.now() ||
    route.connections.size >= 32
  )
    return peer.destroy();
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
    !route.active() ||
    peer.destroyed ||
    until <= Date.now()
  )
    return peer.destroy();
  const upstream = new WebSocket(
    "ws://127.0.0.1:" + port + req.url,
    h["sec-websocket-protocol"] ? [h["sec-websocket-protocol"]] : [],
    {
      ...limits,
      handshakeTimeout: 3000,
      createConnection: () => socket,
    },
  );
  upstream.on("error", () => peer.destroy());
  await once(upstream, "open");
  if (
    peer.destroyed ||
    epoch !== route.epoch() ||
    !route.active() ||
    until <= Date.now()
  )
    return upstream.terminate();
  server.handleUpgrade(req, peer, head, (client) => {
    relay(upstream, client);
    relay(client, upstream);
  });
}
