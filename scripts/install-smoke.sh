#!/usr/bin/env bash
set -euo pipefail
umask 077
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp/home"
mkdir "$HOME"
git archive --format=tar --prefix=preview/ HEAD | tar -xf - -C "$tmp"
cd "$tmp/preview"
uname -sm
node -v
time ./install.sh
bin="$HOME/.local/bin/preview"
test -x "$bin"
# Follow the installed guide from a fresh terminal outside the checkout.
(
  cd "$HOME"
  grep -Fxq 'export PATH="$HOME/.local/bin:$PATH"' .local/share/preview/provider/README.md
  mkdir tools
  ln -s "$(command -v node)" tools/node
  export PATH="$HOME/tools"
  if command -v preview; then exit 1; fi
  export PATH="$HOME/.local/bin:$PATH"
  test "$(command -v preview)" = "$bin"
  preview --version
)
if [[ $(uname -s) = Darwin ]]; then
  test -x "$HOME/.local/share/preview/darwin-owner"
  result=$("$HOME/.local/share/preview/darwin-owner" --self-check)
  test -z "$result"
  node scripts/darwin-owner.mjs
  # Exercise the same installed helper through a second spelling of HOME.
  ln -s "$HOME" "$tmp/alias"
  HOME="$tmp/alias" node scripts/darwin-owner.mjs
  # A successful compile alone does not establish that the helper can run.
  (
    export HOME="$tmp/failed"
    mkdir "$HOME"
    awk '{print} /^int main\(/ {print "  return 1;"}' darwin-owner.c > "$tmp/broken.c"
    mv "$tmp/broken.c" darwin-owner.c
    if ./install.sh >"$tmp/failure.log" 2>&1; then exit 1; fi
    grep -F 'macOS helper could not verify itself' "$tmp/failure.log"
    test ! -e "$HOME/.local/share/preview"
    test ! -L "$HOME/.local/bin/preview"
  )
fi
test -s "$HOME/.local/share/preview/LICENSE"
test -s "$HOME/.local/share/preview/provider/start.js"
(
  cd "$HOME/.local/share/preview"
  node --input-type=module - "$bin" <<'NODE'
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const command = process.argv[2];
const manifest = JSON.parse(readFileSync("package.json", "utf8"));
const help = JSON.parse(execFileSync(command, ["--help"]));
const guide = help.owner.selfHostedGuide;
assert.equal(guide, "~/.local/share/preview/provider/README.md");
assert.ok(readFileSync("provider/README.md", "utf8").length);
const client = new Client({ name: "probe", version: "1" });
try {
  await client.connect(new StdioClientTransport({ command, args: ["mcp"] }));
  assert.equal(client.getServerVersion().name, "local-preview");
  assert.equal(client.getServerVersion().version, manifest.version);
  const { tools } = await client.listTools();
  for (const name of ["preview_list", "preview_setup", "preview_doctor"]) {
    const tool = tools.find((t) => t.name === name);
    assert.ok(tool?.description.includes(guide), name);
  }
  const skillPath = help.owner.agentSetup.skill;
  assert.equal(skillPath, "~/.local/share/preview/skills/private-preview/SKILL.md");
  const skill = readFileSync(process.env.HOME + skillPath.slice(1), "utf8");
  assert.ok(skill.includes(guide));
} finally {
  await client.close();
}

// A version bump in this disposable install must reach both entry points,
// even when the agent starts outside the installation directory.
const version = manifest.version + "+smoke";
writeFileSync("package.json", JSON.stringify({ ...manifest, version }));
const cwd = process.env.HOME;
const agent = new Client({ name: "version-probe", version: "1" });
try {
  await agent.connect(new StdioClientTransport({ command, args: ["mcp"], cwd }));
  assert.equal(agent.getServerVersion().version, version);
  assert.deepEqual(JSON.parse(execFileSync(command, ["--version"], { cwd })), { version });
} finally {
  await agent.close();
}
NODE
)
if ./install.sh; then exit 1; fi
./uninstall.sh
test ! -L "$bin"
test ! -e "$HOME/.local/share/preview"
mkdir -p "$bin"
if ./install.sh; then exit 1; fi
test -d "$bin"
test ! -e "$bin/cli.js"
