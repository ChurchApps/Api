#!/usr/bin/env bash
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_RUN_ID:-} =~ ^[0-9]+$ && ${GITHUB_RUN_ATTEMPT:-} =~ ^[0-9]+$ ]]
stack="api-demo-sqlite-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
dir="$RUNNER_TEMP/$stack"
if [[ -s "$dir/id" ]]; then
  id=$(cat "$dir/id")
  [[ "$id" == arn:aws:cloudformation:us-east-2:*:stack/"$stack"/* ]]
  aws cloudformation delete-stack --stack-name "$id"
fi
if [[ -s "$dir/bucket" ]]; then
  aws s3api delete-object --bucket "$(cat "$dir/bucket")" --key "sqlite-demo/$stack.tgz" >/dev/null
fi
if [[ -n ${id:-} ]]; then
  aws cloudformation wait stack-delete-complete --stack-name "$id"
  echo "Removed $stack"
fi
