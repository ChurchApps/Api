#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
cd "$root/tools/sqlite-lab"
exec env -i PATH="$PATH" TZ=UTC SQLITE_LAB=1 DOTENV_CONFIG_PATH=/dev/null AWS_EC2_METADATA_DISABLED=true node --import tsx "$root/tools/sqlite-lab/roundtrip.ts" "$@"
