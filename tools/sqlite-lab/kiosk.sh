#!/bin/bash
# Build a disposable copy of the existing B1Checkin checkout. No changes to the original.
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$(mktemp -d /tmp/b1-kiosk-XXXXXXXX)
trap 'rm -rf -- "$root"' EXIT
git -C ../B1Checkin archive HEAD | tar -x -C "$root"
(
  cd "$root"
  # Expo static export can bake in the prod default even with EXPO_PUBLIC_STAGE=dev.
  # Make dev the only choice and serve both APIs from the test process.
  node <<'JS'
const fs = require('node:fs');
const path = 'src/helpers/EnvironmentHelper.ts';
let code = fs.readFileSync(path,'utf8');
if (!code.includes('const stage = process.env.EXPO_PUBLIC_STAGE || "prod";')) throw Error("Check kiosk environment setup");
code = code.replace('const stage = process.env.EXPO_PUBLIC_STAGE || "prod";', 'const stage = String("dev");')
  .replaceAll('"http://127.0.0.1:8084/', 'window.location.origin + "/');
fs.writeFileSync(path, code);
JS
  YARN_ENABLE_NETWORK=0 YARN_ENABLE_SCRIPTS=0 yarn install --immutable --mode=skip-build
  node_modules/.bin/patch-package
  EXPO_PUBLIC_STAGE=dev EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 CI=1 node_modules/.bin/expo export --platform web --max-workers 2
)
tools/sqlite-lab/church.sh --kiosk "$root"
