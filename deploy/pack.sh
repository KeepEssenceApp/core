#!/usr/bin/env bash
# Makes the archive of one release: what a server needs to run the core, and nothing of the source.
#   deploy/pack.sh [output directory]     (from the repository root, on a clean checkout of the commit to release)
# In it: dist/ (the bundled server and the two import tools), migrations/, package.json and package-lock.json
# (for `npm ci --omit=dev` on the server), .npmrc, and deploy/. Its name is the commit: keepessence-core-<commit>.tar.gz
set -euo pipefail
cd "$(dirname "$0")/.."
out=$(mkdir -p "${1:-.}" && cd "${1:-.}" && pwd)
if [ -n "$(git status --porcelain)" ]; then echo "the working tree has changes; a release is made from a commit" >&2; exit 1; fi
version=$(git rev-parse --short=12 HEAD)
npm ci --no-audit --no-fund >&2
npm run build:node >&2
name=keepessence-core-$version
tar -czf "$out/$name.tar.gz" --owner=0 --group=0 --transform "s,^,$name/," \
  dist/server.mjs dist/server.mjs.map dist/import-d1.mjs dist/import-d1.mjs.map dist/import-files.mjs dist/import-files.mjs.map \
  migrations package.json package-lock.json .npmrc deploy
(cd "$out" && sha256sum "$name.tar.gz" > "$name.tar.gz.sha256")
echo "$out/$name.tar.gz"
