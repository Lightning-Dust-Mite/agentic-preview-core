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
if [[ $(uname -s) = Darwin ]]; then
  test -x "$HOME/.local/share/preview/darwin-owner"
  node scripts/darwin-owner.mjs
fi
test -s "$HOME/.local/share/preview/LICENSE"
test -s "$HOME/.local/share/preview/provider/start.js"
test -s "$HOME/.local/share/preview/skills/private-preview/SKILL.md"
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1"}}}' | "$bin" mcp | grep -q '"serverInfo"'
if ./install.sh; then exit 1; fi
./uninstall.sh
test ! -L "$bin"
test ! -e "$HOME/.local/share/preview"
mkdir -p "$bin"
if ./install.sh; then exit 1; fi
test -d "$bin"
test ! -e "$bin/cli.js"
