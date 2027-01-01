import { mkdirSync } from "node:fs";
import { join } from "node:path";

export function trialLogDirectory(home) {
  const dir = join(home, ".local/state/peekfinch");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
