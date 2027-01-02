import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { existsSync } from "node:fs";

// Use an OS-released write lock. Never remove a legacy
// setup marker, which may still belong to a running installation.
export function acquire(root, name = "setup") {
  if (existsSync(join(root, name + ".lock"))) throw Error("SETUP_BUSY");
  const db = new DatabaseSync(join(root, name + ".sqlite"));
  try {
    db.exec("BEGIN IMMEDIATE");
    return () => db.close();
  } catch {
    db.close();
    throw Error("SETUP_BUSY");
  }
}
