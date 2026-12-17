// Loaded only by the managed readiness race test, after HOME is isolated.
import { register as original } from "../registry.js";
export * from "../registry.js";
export { transport } from "../transport.js";

let route;
export async function register(...args) {
  route = await original(...args);
  return route;
}
export function retire() {
  route.stop("offline");
}
export const tunnel = {
  exited: new Promise(() => {}),
  stop: async () => true,
};
export async function startTunnel() {
  return tunnel;
}
