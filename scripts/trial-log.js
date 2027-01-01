import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
} from "node:fs";
import { join } from "node:path";

export function trialLogDirectory(home) {
  const dir = join(home, ".local/state/peekfinch");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(
    dir,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const { uid, mode } = fstatSync(fd);
    if (uid !== process.getuid())
      throw Error("Trial log directory belongs to another user");
    if ((mode & 0o7777) !== 0o700) fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
  return dir;
}
