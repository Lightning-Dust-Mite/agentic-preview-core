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

export function finishTrial(result, baselineDir) {
  if (baselineDir) {
    try {
      console.error("Baseline file", writeBaseline(baselineDir, result));
    } catch (error) {
      result.failures.push("baseline file");
      console.error("FAIL baseline file", error.code ?? error.name);
      process.exitCode = 1;
    }
  }
  if (!result.failures.length)
    console.error(
      "PASS browser and connector closed, both ports free, uninstalled, scratch HOME removed",
    );
  process.stdout.write(JSON.stringify(result) + "\n");
}
