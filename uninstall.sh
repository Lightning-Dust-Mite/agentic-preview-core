#!/bin/sh
set -eu
bin="$HOME/.local/bin/preview"
dest="$HOME/.local/share/preview"
test -L "$bin" && test "$(readlink "$bin")" = "$dest/cli.js" || exit 1
test -d "$dest" && test ! -L "$dest" || exit 1
rm "$bin"
rm -rf "$dest"
