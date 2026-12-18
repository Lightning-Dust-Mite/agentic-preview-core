#!/usr/bin/env bash
set -euo pipefail
umask 077
export GH_HOST=github.com
repo=Lightning-Dust-Mite/agentic-preview-core
source_id=${1:?Supply an archive run ID or stable release tag}
sha=${2:?Supply the expected full main commit ID}
pin=${3-}
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || exit 2
if [[ "$source_id" =~ ^[0-9]+$ && $# == 2 ]]; then
  release=false
elif [[ "$source_id" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ &&
        "$pin" =~ ^[0-9a-f]{64}$ && $# == 3 ]]; then
  release=true
else
  exit 2
fi

# Resolve only the exact tag namespace. A release's targetCommitish can
# name a moving branch. Reject nested tags and any non-commit target.
verify_release() {
  local metadata ref object
  metadata=$(gh release view "$source_id" -R "$repo" \
    --json tagName,isDraft,isPrerelease,isImmutable \
    --jq '[.tagName,.isDraft,.isPrerelease,.isImmutable] | @tsv')
  case "$metadata" in
    "$source_id"$'\tfalse\tfalse\ttrue') immutable=true ;;
    "$source_id"$'\tfalse\tfalse\tfalse') immutable=false ;;
    *) exit 1 ;;
  esac
  ref=$(gh api "repos/$repo/git/ref/tags/$source_id" --jq '[.ref,.object.type,.object.sha] | @tsv')
  tag_ref=$ref
  if [[ "$ref" == "refs/tags/$source_id"$'\ttag\t'* ]]; then
    object=${ref##*$'\t'}
    [[ "$object" =~ ^[0-9a-f]{40}$ && "$ref" == "refs/tags/$source_id"$'\ttag\t'"$object" ]] || exit 1
    ref=$(gh api "repos/$repo/git/tags/$object" --jq '[.sha,.tag,.object.type,.object.sha] | @tsv')
    [[ "$ref" == "$object"$'\t'"$source_id"$'\tcommit\t'"$sha" ]] || exit 1
  else
    [[ "$ref" == "refs/tags/$source_id"$'\tcommit\t'"$sha" ]] || exit 1
  fi
}

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/download" "$tmp/extract"
cd "$tmp/download"
if "$release"; then
  verify_release
  initial=$immutable
  initial_ref=$tag_ref
  gh release download "$source_id" -R "$repo" --pattern preview.tar.gz --pattern SHA256SUMS
else
  gh run download "$source_id" -R "$repo" --name "preview-$sha"
fi
for file in preview.tar.gz SHA256SUMS; do
  test -f "$file" && test ! -L "$file" || exit 1
done
actual=$(shasum -a 256 preview.tar.gz | awk '{print $1}')
printf '%s  preview.tar.gz\n' "$actual" | cmp -s - SHA256SUMS
if "$release"; then
  test "$pin" = "$actual"
  if "$immutable"; then
    gh release verify-asset "$source_id" preview.tar.gz -R "$repo"
  fi
fi
gh attestation verify preview.tar.gz -R "$repo" --signer-workflow "$repo/.github/workflows/candidate.yml" --source-ref refs/heads/main --source-digest "$sha" --deny-self-hosted-runners
if "$release"; then
  verify_release
  test "$initial" = "$immutable"
  test "$initial_ref" = "$tag_ref"
fi
tar -xzf preview.tar.gz -C "$tmp/extract"
cd "$tmp/extract"
if "$release"; then
  # Provenance identifies a commit, even if it still declares a development build.
  node -e '
    const { lstatSync, readFileSync } = require("node:fs");
    const file = "preview/package.json";
    try {
      if (lstatSync(file).isFile() &&
          JSON.parse(readFileSync(file, "utf8")).version === process.argv[1])
        process.exit(0);
    } catch {}
    console.error("Release package version must match the tag without its leading v.");
    process.exit(1);
  ' "${source_id#v}"
fi
./preview/install.sh
