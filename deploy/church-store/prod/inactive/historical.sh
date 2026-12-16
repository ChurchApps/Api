#!/usr/bin/env bash
# Fetch the exact source used for the original one-off Ironwood conversion.
set -eu
revision=74e9f52d984fae698e4c5b826499dc6f34a21a11
if ! git cat-file -e "$revision^{commit}" 2>/dev/null; then
  git fetch --depth=1 --no-tags origin "$revision"
fi
git show "$revision:deploy/church-store/lifecycle.cjs" >"$1/historical.cjs"
echo "b673219579c103ca1e90f5883940e82747fb9feea6365d87a07d473c4c660768  $1/historical.cjs" | sha256sum -c --status -
