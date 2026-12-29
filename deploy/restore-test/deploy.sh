#!/usr/bin/env bash
# Installs the weekly restore test and proves it once. Prints no church IDs.
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${GITHUB_REPOSITORY:-} == ChurchApps/Api && ${AWS_REGION:-} == us-east-2 ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
mkdir "$dir/code"
cp deploy/restore-test/restore.mjs deploy/church-store/lifecycle.cjs deploy/church-store/s3-backup.cjs tools/shared-trial/language.mjs "$dir/code/"
(cd "$dir/code" && TZ=UTC touch -t 202601010000 ./* && zip -qX ../code.zip ./*)
bucket=$(aws cloudformation describe-stack-resource --stack-name api-Prod --logical-resource-id ServerlessDeploymentBucket --query StackResourceDetail.PhysicalResourceId --output text)
key="restore-test/$(sha256sum "$dir/code.zip" | cut -c1-64).zip"
aws s3 cp "$dir/code.zip" "s3://$bucket/$key" --only-show-errors
aws cloudformation deploy --stack-name api-prod-restore-test --template-file deploy/restore-test/stack.yaml \
  --parameter-overrides "CodeBucket=$bucket" "CodeKey=$key" --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset
aws lambda wait function-updated-v2 --function-name api-prod-restore-test
aws lambda invoke --function-name api-prod-restore-test --cli-read-timeout 310 --cli-binary-format raw-in-base64-out --payload '{}' "$dir/result" >"$dir/reply"
if jq -e 'has("FunctionError")' "$dir/reply" >/dev/null; then echo "The restore test failed to run"; exit 1; fi
jq -r '"Restored \(.churches|length) churches in \(.seconds) seconds",
  (.churches[] | .kind as $kind | .copies | to_entries[] | "\($kind) church, \(.key): \(if .value.none then "no copy yet" elif .value.ok then "opened" else "FAILED " + .value.reason end)"),
  "shared directory: \(if .directory.ok then "opened" else "FAILED " + .directory.reason end)"' "$dir/result"
jq -e '.directory.ok and ([.churches[].copies[].ok] | length > 0 and all)' "$dir/result" >/dev/null
