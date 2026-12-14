import { join } from "node:path";
import {
  mkdirSync,
  lstatSync,
  existsSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  rmdirSync,
  realpathSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { directory, privateJSON } from "../registry.js";
import {
  client,
  owner,
  journal,
  preflight,
  provision,
  rollback,
} from "./cloudflare.js";

async function run() {
  process.umask(0o077);
  const [operation, file, ...extra] = process.argv.slice(2);
  if (
    !["plan", "apply", "rollback"].includes(operation) ||
    !file ||
    extra.length
  )
    throw Error("INVALID_ARGUMENT");
  const root = join(directory, "cloudflare");
  const checkDir = (dir) => {
    const s = lstatSync(dir);
    if (!s.isDirectory() || s.uid !== process.getuid() || s.mode & 0o077)
      throw Error("PRIVATE_DIRECTORY_REQUIRED");
  };
  checkDir(directory);
  if (realpathSync(file) !== join(realpathSync(directory), "cloudflare.json"))
    throw Error("PRIVATE_FILE_REQUIRED");
  const c = privateJSON(file, owner);
  const api = client(c.token);
  if (operation === "plan")
    return { dryRun: true, ...(await preflight(c, api)) };
  mkdirSync(root, { recursive: true, mode: 0o700 });
  checkDir(root);
  const stateFile = join(root, "journal.json");
  const token = join(root, "tunnel.token");
  const connector = join(root, "connector.json");
  const lock = join(root, "setup.lock");
  mkdirSync(lock);
  function write(file, data) {
    writeFileSync(file, data, { flag: "wx", mode: 0o600, flush: true });
  }
  function save(state) {
    const temp = join(root, "journal-" + randomUUID());
    write(temp, JSON.stringify(state));
    renameSync(temp, stateFile);
  }
  try {
    if (operation === "rollback") {
      const state = privateJSON(
        stateFile,
        z.object({
          accountId: z.string(),
          zoneId: z.string(),
          device: z.string(),
          tag: z.uuid(),
          resources: z.array(z.unknown()),
          pending: z.unknown().optional(),
        }),
      );
      await rollback(c, api, state, save);
      for (const f of [token, connector, stateFile])
        if (existsSync(f)) unlinkSync(f);
      return { rolledBack: true };
    }
    if ([stateFile, token, connector].some((f) => existsSync(f)))
      throw Error("EXISTING_SETUP");
    const plan = await provision(c, api, journal(c), save, (services, key) => {
      write(connector, JSON.stringify(services));
      write(token, key);
    });
    return { provisioned: true, ...plan, remoteHealth: "unverified" };
  } finally {
    rmdirSync(lock);
  }
}

try {
  console.log(JSON.stringify(await run()));
} catch (error) {
  const code = /^[A-Z_0-9]{3,48}$/.test(error.message)
    ? error.message
    : "SETUP_FAILED";
  console.log(
    JSON.stringify({
      error: code,
      check: "Verify private config, authorization and rollback journal.",
    }),
  );
  process.exitCode = 1;
}
