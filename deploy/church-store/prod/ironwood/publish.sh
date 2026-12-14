#!/usr/bin/env bash
# Only the new backup publisher stack. Never change the running worker or bucket.
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
stack=api-prod-backups-Hchi650pfrH
base=deploy/church-store/prod/ironwood
bucket=$(aws cloudformation describe-stacks --stack-name api-prod-church-storage --query "Stacks[0].Outputs[?OutputKey=='Bucket'].OutputValue" --output text)
[[ $bucket =~ ^api-prod-church-storage-bucket-[a-z0-9]+$ ]]
[[ $(aws s3api get-bucket-versioning --bucket "$bucket" --query Status --output text) == Enabled ]]
sed -e '/# INSERT_PUBLISHER/,$d' "$base/publish.yaml" >"$dir/template.yaml"
sed 's/^/          /' "$base/publish.cjs" >>"$dir/template.yaml"
sed -e '1,/# INSERT_PUBLISHER/d' "$base/publish.yaml" >>"$dir/template.yaml"
aws cloudformation deploy --stack-name "$stack" --template-file "$dir/template.yaml" \
  --parameter-overrides "Bucket=$bucket" --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset
fn=$(aws cloudformation describe-stacks --stack-name "$stack" --query "Stacks[0].Outputs[?OutputKey=='Publisher'].OutputValue" --output text)
[[ $fn == "$stack-Publisher-"* ]]
aws lambda invoke --function-name "$fn" --cli-read-timeout 65 "$dir/report" |
  jq -e '.StatusCode==200 and .FunctionError==null' >/dev/null || { jq -r '.errorType' "$dir/report"; exit 1; }
jq -ec 'select(.total>0) | {copied,total}' "$dir/report"
