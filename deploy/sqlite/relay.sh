#!/usr/bin/env bash
# The four pinned versions remain unchanged. Publish only the lifecycle alias.
set -euo pipefail
umask 077
[[ $GITHUB_REF == refs/heads/main && $GITHUB_REPOSITORY == ChurchApps/Api && $STAGE == Prod ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
slot=$(aws lambda get-function-configuration --function-name api-Prod-web --query Environment.Variables.SQLITE_SIGNING_SLOT --output text)
case "$slot" in
  a|b) echo "Signed deployment uses the staged church relay"; exit 0 ;;
  legacy|None) ;;
  *) exit 1 ;;
esac
fn=api-Prod-church-store
cp deploy/church-store/prod/registrations/relay.cjs "$dir/index.js"
chmod 644 "$dir/index.js"
TZ=UTC touch -t 200001010000 "$dir/index.js"
(cd "$dir" && TZ=UTC zip -Xq relay.zip index.js)
hash=$(openssl dgst -sha256 -binary "$dir/relay.zip" | openssl base64 -A)
aws lambda get-function-configuration --function-name "$fn" --qualifier 4 >"$dir/v4"
aws lambda get-function-configuration --function-name "$fn" >"$dir/live"
jq -e --slurpfile old "$dir/v4" --arg new "$hash" '
 .State=="Active" and .Environment==$old[0].Environment and .Role==$old[0].Role and
 .VpcConfig==$old[0].VpcConfig and (.CodeSha256==$old[0].CodeSha256 or .CodeSha256==$new)' "$dir/live" >/dev/null
if [[ $(jq -r .CodeSha256 "$dir/live") != "$hash" ]]; then
  aws lambda update-function-code --function-name "$fn" --zip-file "fileb://$dir/relay.zip" \
    --revision-id "$(jq -er .RevisionId "$dir/live")" --publish >"$dir/published"
  version=$(jq -er --arg hash "$hash" 'select(.CodeSha256==$hash)|.Version' "$dir/published")
else
  version=$(aws lambda list-versions-by-function --function-name "$fn" | jq -er --arg hash "$hash" '[.Versions[]|select(.CodeSha256==$hash and .Version!="$LATEST")]|last.Version')
fi
[[ $version =~ ^[0-9]+$ && $version -gt 4 ]]
aws lambda wait function-active-v2 --function-name "$fn" --qualifier "$version"
if aws lambda get-alias --function-name "$fn" --name lifecycle >"$dir/alias" 2>"$dir/error"; then
  [[ $(jq -r .FunctionVersion "$dir/alias") == "$version" ]]
else
  grep -q ResourceNotFoundException "$dir/error"
  aws lambda create-alias --function-name "$fn" --name lifecycle --function-version "$version" >/dev/null
fi
