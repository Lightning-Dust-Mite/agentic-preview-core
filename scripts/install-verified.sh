#!/usr/bin/env bash
set -euo pipefail
umask 077
repo=Lightning-Dust-Mite/agentic-preview-core
run=${1:?Supply the archive workflow run ID and exact main commit}
sha=${2:?Supply the expected full main commit ID}
[[ "$run" =~ ^[0-9]+$ && "$sha" =~ ^[0-9a-f]{40}$ ]] || exit 2
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
gh run download "$run" -R "$repo" --name "preview-$sha"
gh attestation verify preview.tar.gz -R "$repo" --signer-workflow "$repo/.github/workflows/candidate.yml" --source-ref refs/heads/main --source-digest "$sha" --deny-self-hosted-runners
expected=$(awk 'NF == 2 && $2 == "preview.tar.gz" {print $1}' SHA256SUMS)
test "$expected" = "$(shasum -a 256 preview.tar.gz | awk '{print $1}')"
tar -xzf preview.tar.gz
./preview/install.sh
