#!/usr/bin/env bash
# Exercise archive isolation only. This fixture is not signing evidence.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# A clean shell must explain what to fix before creating an installation.
mkdir "$tmp/tools" "$tmp/home"
ln -s "$(command -v dirname)" "$tmp/tools/dirname"
ln -s "$(command -v git)" "$tmp/tools/git"
expect_failure() {
  if HOME="$tmp/home" PATH="$tmp/tools" ./install.sh >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
  test ! -s "$tmp/out"
  grep -Fq "$1" "$tmp/error"
}
expect_failure "Node.js 24"
ln -s "$(command -v node)" "$tmp/tools/node"
expect_failure "lsof"
test ! -e "$tmp/home/.local"
for tool in lsof ps npm; do ln -s "$(command -v "$tool")" "$tmp/tools/$tool"; done
mkdir -p "$tmp/home/.local/bin"
ln -s "$tmp/missing" "$tmp/home/.local/bin/preview"
expect_failure '~/.local/bin/preview'
test "$(readlink "$tmp/home/.local/bin/preview")" = "$tmp/missing"
test ! -e "$tmp/home/.local/share"
mv "$tmp/home/.local/bin/preview" "$tmp/saved-link"
mkdir -p "$tmp/home/.local/share/preview"
echo retained > "$tmp/home/.local/share/preview/sentinel"
expect_failure '~/.local/share/preview'
test "$(cat "$tmp/home/.local/share/preview/sentinel")" = retained
test ! -L "$tmp/home/.local/bin/preview"

mkdir "$tmp/preview"
cat > "$tmp/preview/install.sh" <<'SH'
#!/bin/sh
set -eu
test ! -e ./preview/unattested
test ! -e .npmrc
echo ok > "$FIXTURE/result"
SH
chmod +x "$tmp/preview/install.sh"
archive_version() {
  printf '{"version":"%s"}\n' "$1" > "$tmp/preview/package.json"
  tar -C "$tmp" -czf "$tmp/fixture.tar.gz" preview
  pin=$(shasum -a 256 "$tmp/fixture.tar.gz" | awk '{print $1}')
}
cat > "$tmp/gh" <<'SH'
#!/bin/sh
set -eu
test "$GH_HOST" = github.com
repo=Lightning-Dust-Mite/agentic-preview-core
tag=v0.1.0
object=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
case "$1 $2" in
'release view')
  test "$3 $4 $5" = "$tag -R $repo"
  case "$MODE" in
    draft) printf '%s\ttrue\tfalse\tfalse\n' "$tag" ;;
    pre) printf '%s\tfalse\ttrue\tfalse\n' "$tag" ;;
    mutable) printf '%s\tfalse\tfalse\tfalse\n' "$tag" ;;
    *) printf '%s\tfalse\tfalse\ttrue\n' "$tag" ;;
  esac ;;
"api repos/$repo/git/ref/tags/$tag")
  case "$MODE" in
    annotated|nested|swapped) printf 'refs/tags/%s\ttag\t%s\n' "$tag" "$object" ;;
    wrong-tag) printf 'refs/heads/%s\tcommit\t%s\n' "$tag" "$sha" ;;
    wrong-target) printf 'refs/tags/%s\tcommit\t%s\n' "$tag" "$object" ;;
    moved)
      if test -f "$FIXTURE/downloaded"; then sha=$object; fi
      printf 'refs/tags/%s\tcommit\t%s\n' "$tag" "$sha" ;;
    *) printf 'refs/tags/%s\tcommit\t%s\n' "$tag" "$sha" ;;
  esac ;;
"api repos/$repo/git/tags/$object")
  if test "$MODE" = nested; then
    printf '%s\t%s\ttag\t%s\n' "$object" "$tag" "$sha"
  else
    if test "$MODE" = swapped; then object=$sha; fi
    printf '%s\t%s\tcommit\t%s\n' "$object" "$tag" "$sha"
  fi ;;
'release verify-asset')
  test "$3 $4 $5 $6" = "$tag preview.tar.gz -R $repo"
  test "$MODE" != unsigned
  touch "$FIXTURE/verified" ;;
'run download'|'release download')
  if test "$1" = release; then
    test "$3 $4 $5 $6 $7 $8 $9" = "$tag -R $repo --pattern preview.tar.gz --pattern SHA256SUMS"
    touch "$FIXTURE/downloaded"
  else
    test "$3 $4 $5 $6 $7" = "11 -R $repo --name preview-$sha"
  fi
  mkdir preview
  touch preview/unattested .npmrc
  cp "$FIXTURE/fixture.tar.gz" preview.tar.gz
  shasum -a 256 preview.tar.gz > SHA256SUMS
  case "$MODE" in
    archive-link) rm preview.tar.gz; ln -s "$FIXTURE/fixture.tar.gz" preview.tar.gz ;;
    digest-link) mv SHA256SUMS original; ln -s original SHA256SUMS ;;
    bad-digest) echo '0000  preview.tar.gz' > SHA256SUMS ;;
    extra-line) echo '0000  other' >> SHA256SUMS ;;
  esac ;;
'attestation verify')
  test "$*" = "attestation verify preview.tar.gz -R $repo --signer-workflow $repo/.github/workflows/candidate.yml --source-ref refs/heads/main --source-digest $sha --deny-self-hosted-runners"
  test "$MODE" != rejected ;;
*) exit 2 ;;
esac
SH
chmod +x "$tmp/gh"
export PATH="$tmp:$PATH" FIXTURE="$tmp"
export sha=abcdefabcdefabcdefabcdefabcdefabcdefabcd
archive_version 0.1.0-dev
MODE=extra bash scripts/install-verified.sh 11 "$sha"
test "$(cat "$tmp/result")" = ok
rm "$tmp/result"
for mode in archive-link digest-link bad-digest rejected; do
  if MODE="$mode" bash scripts/install-verified.sh 11 "$sha"; then exit 1; fi
  test ! -e "$tmp/result"
done
archive_version 0.1.0
for mode in immutable mutable annotated; do
  MODE="$mode" bash scripts/install-verified.sh v0.1.0 "$sha" "$pin"
  test "$(cat "$tmp/result")" = ok
  if test "$mode" = mutable; then test ! -e "$tmp/verified"; else test -f "$tmp/verified"; fi
  rm -f "$tmp/verified" "$tmp/result" "$tmp/downloaded"
done
for mode in draft pre wrong-tag wrong-target nested swapped moved unsigned rejected extra-line archive-link digest-link; do
  if MODE="$mode" bash scripts/install-verified.sh v0.1.0 "$sha" "$pin"; then exit 1; fi
  test ! -e "$tmp/result"
  rm -f "$tmp/downloaded" "$tmp/verified"
done
for tag in latest v0.1.0-rc1 refs/tags/v0.1.0; do
  if MODE=immutable bash scripts/install-verified.sh "$tag" "$sha" "$pin"; then exit 1; fi
done
if MODE=immutable bash scripts/install-verified.sh v0.1.0 "$sha"; then exit 1; fi
if MODE=immutable bash scripts/install-verified.sh v0.1.0 "$sha" "$(printf '%064d' 0)"; then exit 1; fi
test ! -e "$tmp/result"
for version in 0.1.0-dev 0.1.1; do
  archive_version "$version"
  if MODE=immutable bash scripts/install-verified.sh v0.1.0 "$sha" "$pin" 2>"$tmp/error"; then
    echo "Installed $version under tag v0.1.0" >&2
    exit 1
  fi
  test ! -e "$tmp/result"
  grep -Fq 'package version' "$tmp/error"
done
