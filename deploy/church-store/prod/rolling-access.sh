#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
trap 'echo "Backup upgrade stopped at line $LINENO" >&2' ERR
base=deploy/church-store/prod
store=api-prod-church-storage

outputs(){
  aws cloudformation describe-stacks --stack-name "$1" --query 'Stacks[0]' |
    jq -ce 'select(.EnableTerminationProtection and (.StackStatus=="CREATE_COMPLETE" or .StackStatus=="UPDATE_COMPLETE")) | .Outputs | map({key:.OutputKey,value:.OutputValue})|from_entries'
}
network=$(outputs "$store")
# Reject replacement, removal, or unrelated changes even for an existing stack.
update(){
  local stack=$1 template=$2 logical=$3 change="direct-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}-$3"
  shift 3
  aws cloudformation create-change-set --stack-name "$stack" --change-set-name "$change" --change-set-type UPDATE \
    --template-body "file://$template" "$@" >/dev/null
  if ! aws cloudformation wait change-set-create-complete --stack-name "$stack" --change-set-name "$change" 2>"$dir/wait";then
    aws cloudformation describe-change-set --stack-name "$stack" --change-set-name "$change" --query StatusReason --output text >"$dir/reason"
    aws cloudformation delete-change-set --stack-name "$stack" --change-set-name "$change"
    grep -Eq "didn't contain changes|No updates are to be performed" "$dir/reason" || { cat "$dir/reason"; return 1; }
    return 0
  fi
  aws cloudformation describe-change-set --stack-name "$stack" --change-set-name "$change" --query 'Changes[].ResourceChange' |
    jq -e --arg logical "$logical" 'map({Action,LogicalResourceId,Replacement})|.,(length==1 and .[0].Action=="Modify" and .[0].LogicalResourceId==$logical and .[0].Replacement=="False")'
  aws cloudformation execute-change-set --stack-name "$stack" --change-set-name "$change"
  aws cloudformation wait stack-update-complete --stack-name "$stack"
}
writer(){
  update "$access" "$1" Writer --capabilities CAPABILITY_IAM --parameters ParameterKey=Bucket,UsePreviousValue=true \
    ParameterKey=Network,UsePreviousValue=true ParameterKey=Source,UsePreviousValue=true
}

if [[ ${REGISTRATIONS_ONLY:-false} != true ]]; then
aws cloudformation deploy --stack-name api-prod-church-rolling --template-file "$base/../rolling.yaml" \
  --parameter-overrides Stage=prod --no-fail-on-empty-changeset
aws cloudformation update-termination-protection --stack-name api-prod-church-rolling --enable-termination-protection >/dev/null
fi
bucket=$(outputs api-prod-church-rolling | jq -er .Bucket)
[[ $bucket == api-prod-church-rolling-428019619026-us-east-2 ]]
status=$(aws s3api get-bucket-versioning --bucket "$bucket" --query Status --output text)
[[ -z $status || $status == None ]]
aws s3api get-public-access-block --bucket "$bucket" | jq -e '.PublicAccessBlockConfiguration | .BlockPublicAcls and .BlockPublicPolicy and .IgnorePublicAcls and .RestrictPublicBuckets' >/dev/null
aws s3api get-bucket-policy-status --bucket "$bucket" |jq -e '.PolicyStatus.IsPublic==false' >/dev/null
aws s3api get-bucket-encryption --bucket "$bucket" | jq -e '.ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault.SSEAlgorithm=="AES256"' >/dev/null
echo "Verified private encrypted bucket without versioning"
update "$store" "$base/storage.yaml" Artifacts
[[ $(outputs "$store" |jq -Sc .) == $(jq -Sc . <<<"$network") ]]
if [[ ${REGISTRATIONS_ONLY:-false} == true ]]; then
  if [[ ${UPDATE_REGISTRATION_WRITER:-false} == true ]];then
    access=api-prod-registrations-access
    writer "$base/registrations/access.yaml"
  fi
  exit 0
fi
access=api-prod-single-church-access
writer "$base/pilot/access.yaml"
access=api-prod-ironwood-access
writer "$base/ironwood/access.yaml"
if [[ ${UPDATE_REGISTRATION_WRITER:-false} == true ]];then
  access=api-prod-registrations-access
  writer "$base/registrations/access.yaml"
fi
echo "Verified the gateway and production worker role updates"
