#!/usr/bin/env bash
# Exercise archive isolation only. This fixture is not signing evidence.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/preview"
cat > "$tmp/preview/install.sh" <<'SH'
#!/bin/sh
set -eu
test ! -e ./preview/unattested
test ! -e .npmrc
echo ok > "$FIXTURE/result"
SH
chmod +x "$tmp/preview/install.sh"
tar -C "$tmp" -czf "$tmp/fixture.tar.gz" preview
cat > "$tmp/gh" <<'SH'
#!/bin/sh
set -eu
case "$1 $2" in
'run download')
  mkdir preview
  touch preview/unattested .npmrc
  cp "$FIXTURE/fixture.tar.gz" preview.tar.gz
  shasum -a 256 preview.tar.gz > SHA256SUMS
  case "$MODE" in
    archive-link) rm preview.tar.gz; ln -s "$FIXTURE/fixture.tar.gz" preview.tar.gz ;;
    digest-link) mv SHA256SUMS original; ln -s original SHA256SUMS ;;
    bad-digest) echo '0000  preview.tar.gz' > SHA256SUMS ;;
  esac ;;
'attestation verify') test "$MODE" != rejected ;;
*) exit 2 ;;
esac
SH
chmod +x "$tmp/gh"
export PATH="$tmp:$PATH" FIXTURE="$tmp"
sha=abcdefabcdefabcdefabcdefabcdefabcdefabcd
MODE=extra bash scripts/install-verified.sh 11 "$sha"
test "$(cat "$tmp/result")" = ok
rm "$tmp/result"
for mode in archive-link digest-link bad-digest rejected; do
  if MODE="$mode" bash scripts/install-verified.sh 11 "$sha"; then exit 1; fi
  test ! -e "$tmp/result"
done
