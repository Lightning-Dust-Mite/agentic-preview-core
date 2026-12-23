import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { extname } from "node:path";
const exec = promisify(execFile);
const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};
export async function snapshot({ root, revision, folder }) {
  const git = async (...args) =>
    (
      await exec(
        "/usr/bin/git",
        ["--no-replace-objects", "-C", root, ...args],
        {
          encoding: "buffer",
          timeout: 5000,
          maxBuffer: 8 * 1024 * 1024,
          env: {
            PATH: "/usr/bin:/bin",
            GIT_NO_LAZY_FETCH: "1",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_TERMINAL_PROMPT: "0",
          },
        },
      )
    ).stdout;
  if ((await git("cat-file", "-t", revision)).toString().trim() !== "commit")
    throw Error("NOT_COMMIT");
  const tree = await git("ls-tree", "-rz", revision, "--", folder + "/");
  const files = new Map();
  let bytes = 0;
  for (const record of tree.toString().split("\0").filter(Boolean)) {
    const match = /^100(?:644|755) blob ([a-f0-9]{40,64})\t(.+)$/.exec(record);
    if (!match || !match[2].startsWith(folder + "/"))
      throw Error("UNSUPPORTED_TREE");
    const path = match[2].slice(folder.length);
    const type = types[extname(path)];
    if (!type || !/^([/][a-zA-Z0-9_-][a-zA-Z0-9_.-]*)+$/.test(path)) continue;
    if (files.size >= 1000) throw Error("TREE_LIMIT");
    const body = await git("cat-file", "blob", match[1]);
    bytes += body.length;
    if (bytes > 64 * 1024 * 1024) throw Error("TREE_LIMIT");
    files.set(path, { type, body });
  }
  if (!files.has("/index.html")) throw Error("NO_INDEX");
  return (req, res, output) => {
    const path = req.url.split("?")[0];
    const file = files.get(path.endsWith("/") ? path + "index.html" : path);
    if (!file || !["HEAD", "GET"].includes(req.method)) {
      res.writeHead(404);
      return res.end();
    }
    if (req.method === "GET" && output && !output.take(file.body.length)) {
      res.writeHead(403, { "x-preview-error": "output_limit" });
      return res.end();
    }
    res.writeHead(200, {
      "content-type": file.type,
      "content-length": file.body.length,
    });
    res.end(file.body);
  };
}
