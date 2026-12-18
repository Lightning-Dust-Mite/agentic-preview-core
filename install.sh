#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"
install_error() {
  printf '%s\n' "$1" >&2
  exit 1
}
if ! command -v node >/dev/null || ! node -e 'if(Number(process.versions.node.split(".")[0])!==24)process.exit(1)'; then
  install_error 'Use Node.js 24 in this terminal. Check node -v before retrying.'
fi
for tool in git lsof ps npm; do
  command -v "$tool" >/dev/null || install_error "Install $tool or add it to PATH in this terminal."
done
prefix="$HOME/.local"
dest="$prefix/share/preview"
for path in bin/preview share/preview; do
  if [ -e "$prefix/$path" ] || [ -L "$prefix/$path" ]; then
    install_error "Installation stopped. Check the existing ~/.local/$path before retrying."
  fi
done
mkdir -p "$prefix/share" "$prefix/bin"
mkdir "$dest"
trap 'rm -rf "$dest"' EXIT
cp LICENSE package.json package-lock.json cli.js ipc.js device.js tunnel-owner.js transport.js app-cookies.js gateway.js lifecycle.js registry.js snapshot.js websocket.js "$dest/"
# Use the existing compiler only. Never trigger a tools download.
if [ "$(uname -s)" = Darwin ] && /usr/bin/xcode-select -p >/dev/null 2>&1; then
  if /usr/bin/clang -std=c11 -Wall -Wextra -O2 darwin-owner.c -o "$dest/.owner-build"; then
    mv "$dest/.owner-build" "$dest/darwin-owner"
    # Pay first-launch cost before a real app is waiting for an ownership check.
    if ! node -e '
      require("node:child_process").execFileSync(process.argv[1], ["--self-check"], {
        timeout: 10000, stdio: "ignore"
      })
    ' "$dest/darwin-owner" 2>/dev/null; then
      install_error "The macOS helper could not verify itself. Check local execution permissions and retry installation."
    fi
  else
    rm -f "$dest/.owner-build"
    echo "Using standard listener checks. macOS helper build unavailable." >&2
  fi
fi
mkdir -p "$dest/skills/private-preview" "$dest/provider" "$dest/review"
cp skills/private-preview/SKILL.md "$dest/skills/private-preview/"
cp provider/pair.js provider/cloudflare.js provider/setup.js provider/lease.js provider/start.js provider/README.md "$dest/provider/"
cp review/sync.js review/provider.js review/README.md "$dest/review/"
(cd "$dest" && npm ci --ignore-scripts --omit=dev --no-fund --no-audit)
node -e 'require("node:fs").symlinkSync(process.argv[1],process.argv[2])' "$dest/cli.js" "$prefix/bin/preview"
trap - EXIT
echo "Installed $prefix/bin/preview"
