import { acquire } from "./lease.js";
import { join } from "node:path";
import { z } from "zod";
import {
  checkDir,
  config,
  directory,
  privateJSON,
  privateText,
  id,
} from "../registry.js";
import {
  supervise,
  transport,
  tunnelToken,
  verifiedBinary,
} from "../transport.js";

import { cfId, resourceId } from "./cloudflare.js";
const setup = z.strictObject({
  accountId: cfId,
  zoneId: cfId,
  device: id,
  tag: z.uuid(),
  resources: z.array(
    z.strictObject({
      type: z.enum(["tunnel", "app", "policy", "dns"]),
      name: z.string(),
      id: resourceId,
    }),
  ),
});

// An interrupted rollback can leave both generated files on disk. Require
// the complete journal in setup order and exclude concurrent setup changes.
function verifySetup({ device, tag, resources }, services) {
  const expected = [
    ["tunnel", "preview-" + device],
    ...services.flatMap(({ name }) => [
      ["policy", tag + "-" + name],
      ["app", tag + "-" + name],
    ]),
    ...services.map(({ host }) => ["dns", host]),
  ];
  if (
    resources.length !== expected.length ||
    expected.some(
      ([type, name], i) =>
        resources[i].type !== type || resources[i].name !== name,
    )
  )
    throw Error("INCOMPLETE_SETUP");
}

// Report only the failed step. Parser errors can include owner input.
export class TransportSetupError extends Error {}
function loadTransport() {
  let settings;
  try {
    settings = privateJSON(join(directory, "transport.json"), transport);
  } catch (error) {
    if (error.code === "ENOENT")
      throw new TransportSetupError("TRANSPORT_MISSING");
    if (error instanceof SyntaxError || error instanceof z.ZodError)
      throw new TransportSetupError("TRANSPORT_INVALID");
    throw new TransportSetupError("TRANSPORT_PRIVATE_REQUIRED");
  }
  try {
    return verifiedBinary(settings);
  } catch (error) {
    throw new TransportSetupError(
      error.message === "BINARY_MISMATCH"
        ? "BINARY_MISMATCH"
        : "BINARY_UNREADABLE",
    );
  }
}

export async function selfHosted(serve) {
  process.umask(0o077);
  const root = join(directory, "cloudflare");
  checkDir(directory);
  checkDir(root);
  const release = acquire(root);
  try {
    const path = join(root, "connector.json");
    const settings = privateJSON(path, config);
    verifySetup(
      privateJSON(join(root, "journal.json"), setup),
      settings.services,
    );
    const token = tunnelToken.parse(privateText(join(root, "tunnel.token")));
    const executable = loadTransport();
    await serve(path, settings, (cancelled, server) =>
      supervise(server, executable, token, cancelled),
    );
  } finally {
    release();
  }
}
