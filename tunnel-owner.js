// This process owns the only cloudflared child. Its IPC pipe closes even
// after an uncatchable connector exit. Keep the inherited listening file
// descriptor open until transport shutdown, without accepting any requests.
import { spawn } from "node:child_process";
import { monitor } from "./transport.js";

let connection,
  closed = false;
function finish() {
  closed = true;
  if (process.connected) process.disconnect();
  connection?.stop();
}
for (const event of ["disconnect", "SIGTERM", "SIGINT", "SIGHUP", "error"])
  process.on(event, finish);

function reply(ok) {
  if (!closed && process.connected)
    process.send(ok, (error) => {
      if (error) finish();
    });
}
process.once("message", async ({ executable, credential, root }) => {
  try {
    // Keep the port reserved even if this supervisor itself is killed.
    // The child receives only a duplicate listener, never the IPC pipe.
    connection = await monitor(
      executable,
      credential,
      () => closed,
      (file, args, opts) =>
        spawn(file, args, {
          ...opts,
          stdio: ["ignore", "ignore", "ignore", 4],
        }),
      root,
    );
    if (closed) return;
    process.on("message", async () => reply(await connection.ready()));
    reply(true);
    await connection.exited;
  } catch {
    process.exitCode = 1;
  } finally {
    finish();
    await connection?.stop();
  }
});
