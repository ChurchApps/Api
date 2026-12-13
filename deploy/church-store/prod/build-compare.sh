#!/usr/bin/env bash
set -euo pipefail
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
node_modules/.bin/esbuild deploy/church-store/prod/compare.cjs --bundle --platform=node --target=node24 \
  --define:import.meta.url=undefined --outfile="$dir/index.js"
(cd "$dir" && node -e 'require("./index.js").handler(null).then(r=>require("node:assert").equal(r.phase,"challenge"))' && zip -q "$RUNNER_TEMP/compare.zip" index.js)
