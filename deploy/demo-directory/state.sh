#!/bin/bash
# Read the authoritative backend from the deployed demo before any redeploy or reset.
set -euo pipefail
[[ ${AWS_REGION:-} == us-east-2 && ${GITHUB_REPOSITORY:-} == ChurchApps/Api ]]
cfg=$(aws lambda get-function-configuration --function-name api-demo-web --query 'Environment.Variables' --output json)
jq -e '.STAGE=="demo" and .ENVIRONMENT=="demo"' <<<"$cfg" >/dev/null
if jq -e '.DEMO_DIRECTORY_SQLITE=="1"' <<<"$cfg" >/dev/null; then
 echo 'DEMO_DIRECTORY_ACTIVE=1' >> "$GITHUB_ENV"
 echo "Demo is using SQLite directory storage"
else
 jq -e '(.DEMO_DIRECTORY_SQLITE==null) and (.MEMBERSHIP_CONNECTION_STRING|startswith("mysql://"))' <<<"$cfg" >/dev/null
 echo 'DEMO_DIRECTORY_ACTIVE=0' >> "$GITHUB_ENV"
fi
