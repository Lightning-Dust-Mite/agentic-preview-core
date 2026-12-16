import { execFileSync } from "node:child_process";
import { createPublicKey } from "node:crypto";
import { realpathSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { parse } from "tldts";
import { z } from "zod";
import {
  currentBranch,
  checkDir,
  directory,
  domain,
  id,
  identity,
  privateJSON,
} from "../registry.js";
import { transport, verifiedBinary } from "../transport.js";

const pairing = z.strictObject({
  management: domain,
  previewDomain: domain,
  entryDomain: domain.optional(),
  device: z.uuid(),
  publicKey: z.string().startsWith("-----BEGIN PUBLIC KEY-----").max(512),
  token: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
});

// Compare registrable sites, not labels. Sibling hosts under the same
// registrable domain can share parent cookies even when their origins differ.
function publicSite(host) {
  if (!domain.safeParse(host).success || !URL.canParse("https://" + host))
    return null;
  const site = parse(host, { allowPrivateDomains: true });
  return site.isIcann && !site.isPrivate ? site.domain : null;
}
export function validEntry({ management, previewDomain, entryDomain }) {
  if (previewDomain !== "pages.dev")
    return entryDomain === undefined && !previewDomain.endsWith(".pages.dev");
  const control = publicSite(management);
  const entry = publicSite(entryDomain);
  return !!control && !!entry && control !== entry;
}

export function validate(text, host) {
  const binding = pairing.parse(JSON.parse(text));
  const key = createPublicKey(binding.publicKey);
  if (
    binding.management !== host ||
    !validEntry(binding) ||
    host === binding.previewDomain ||
    host.endsWith("." + binding.previewDomain) ||
    binding.previewDomain.endsWith("." + host) ||
    key.asymmetricKeyType !== "ec" ||
    key.asymmetricKeyDetails.namedCurve !== "prime256v1" ||
    key.export({ format: "pem", type: "spki" }).trim() !==
      binding.publicKey.trim()
  )
    throw Error();
  return binding;
}
const run = (cmd, args) =>
  execFileSync(cmd, args, {
    timeout: 3000,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: {
      PATH: "/usr/bin:/bin:/usr/sbin",
      LC_ALL: "C",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trimEnd();
export async function discover(name, processId) {
  id.parse(name);
  if (!/^[1-9]\d{0,8}$/.test(processId)) throw Error();
  const root = realpathSync(".");
  // The first /usr/bin/git launch on macOS can include toolchain startup.
  // This check precedes credential input. Live traffic keeps its short limit.
  const branch = await currentBranch(
    root,
    process.platform === "darwin" ? 15000 : 5000,
  );
  // Inspect only the owner's selected PID. Multiple listeners are ambiguous.
  const names = run("lsof", [
    "-anP",
    "-p",
    processId,
    "-iTCP",
    "-sTCP:LISTEN",
    "-Fn",
  ])
    .split("\n")
    .filter((s) => s.startsWith("n"));
  if (names.length !== 1 || !/^n127\.0\.0\.1:\d+$/.test(names[0]))
    throw Error();
  const port = Number(names[0].split(":")[1]);
  if (port < 1024 || port > 65535 || [48971, 48972].includes(port))
    throw Error();
  const service = {
    name,
    root,
    branch,
    pid: Number(processId),
    port,
    seconds: 1800,
  };
  return { service, generation: await identity(service) };
}

// Read directly from an owner terminal. Never accept secret arguments,
// redirected stdin, pasted commands, log output or an MCP operation.
async function readBinding() {
  const input = process.stdin;
  if (!input.isTTY || !process.stderr.isTTY) throw Error();
  let text = "";
  input.setRawMode(true);
  try {
    process.stderr.write(
      "Paste the dashboard device settings here and press Return. Input is hidden. Ctrl-C cancels.\n",
    );
    for await (const bytes of input.iterator({ destroyOnReturn: false })) {
      text += bytes.toString("utf8");
      if (text.length > 4096 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text))
        throw Error();
      if (/}\s*[\r\n]$/.test(text)) return text;
    }
    throw Error();
  } finally {
    input.setRawMode(false);
    input.pause();
  }
}
export async function pair(host, name, pid) {
  domain.parse(host);
  checkDir(directory);
  const { service, generation } = await discover(name, pid);
  const dest = join(directory, "device.json");
  if ((realpathSync(directory) + sep).startsWith(service.root + sep))
    throw Error();
  const tunnel = privateJSON(join(directory, "transport.json"), transport);
  verifiedBinary(tunnel);
  process.stderr.write(
    "Authorize " +
      service.name +
      " at 127.0.0.1:" +
      service.port +
      " on " +
      host +
      " for 30 minutes.\n",
  );
  const binding = validate(await readBinding(), host);
  if (
    (await identity({ ...service, pairedBranch: service.branch })) !==
    generation
  )
    throw Error();
  writeFileSync(
    dest,
    JSON.stringify({ ...binding, service, tunnel, generation }),
    {
      mode: 0o600,
      flag: "wx",
      flush: true,
    },
  );
  return {
    paired: true,
    service: name,
    branch: service.branch,
    state: "stopped",
  };
}
