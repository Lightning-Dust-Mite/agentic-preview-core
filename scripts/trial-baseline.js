import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeBaseline(dir, result) {
  const { revision } = result;
  const file = join(dir, `baseline-v1-${randomUUID()}.json`);
  const record = {
    ...result,
    schemaVersion: 1,
    revision: revision.replace(/-dirty$/, ""),
    dirty: revision === "unknown" ? null : revision.endsWith("-dirty"),
  };
  writeFileSync(file, JSON.stringify(record, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  return file;
}
