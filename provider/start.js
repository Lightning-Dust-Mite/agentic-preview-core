import { spawn } from "node:child_process";
import { mkdirSync, rmdirSync } from "node:fs";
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
  monitor,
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

export async function selfHosted(serve) {
  process.umask(0o077);
  const root = join(directory, "cloudflare");
  checkDir(directory);
  checkDir(root);
  const lock = join(root, "setup.lock");
  mkdirSync(lock, { mode: 0o700 });
  try {
    const path = join(root, "connector.json");
    const settings = privateJSON(path, config);
    verifySetup(
      privateJSON(join(root, "journal.json"), setup),
      settings.services,
    );
    const token = tunnelToken.parse(privateText(join(root, "tunnel.token")));
    const executable = verifiedBinary(
      privateJSON(join(directory, "transport.json"), transport),
    );
    await serve(path, settings, (cancelled) =>
      monitor(executable, token, cancelled, spawn),
    );
  } finally {
    rmdirSync(lock);
  }
}
