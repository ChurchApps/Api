#!/usr/bin/env bash
# Update only the directory worker's backup permissions. The live template holds
# the packaged boot script, so patch its role and leave every other line alone.
set -euo pipefail
umask 077
stage=${1:-}
[[ $stage == prod || $stage == demo ]]
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
trap 'echo "Directory permission update stopped at line $LINENO" >&2' ERR
stack=api-$stage-directory
aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0]' >"$dir/stack"
jq -e '.EnableTerminationProtection and (.StackStatus=="CREATE_COMPLETE" or .StackStatus=="UPDATE_COMPLETE")' "$dir/stack" >/dev/null
aws cloudformation get-template --stack-name "$stack" --template-stage Original --output json >"$dir/live.json"
result=$(python3 -B deploy/directory-upgrade/access.py "$dir/live.json" "deploy/$stage-directory/stack.yml" "$dir/template")
if [[ $result == current ]]; then
  echo "Directory backup permissions are already current"
  exit 0
fi
[[ $result == changed ]]
jq '[.Parameters[]? | {ParameterKey,UsePreviousValue:true}]' "$dir/stack" >"$dir/parameters"
change="backup-access-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
aws cloudformation create-change-set --stack-name "$stack" --change-set-name "$change" --change-set-type UPDATE \
  --template-body "file://$dir/template" --parameters "file://$dir/parameters" --capabilities CAPABILITY_IAM >/dev/null
aws cloudformation wait change-set-create-complete --stack-name "$stack" --change-set-name "$change"
# Reject anything beyond an in-place edit of the worker role.
if ! aws cloudformation describe-change-set --stack-name "$stack" --change-set-name "$change" --query 'Changes[].ResourceChange' |
  jq -e 'length==1 and .[0].Action=="Modify" and .[0].LogicalResourceId=="WorkerRole" and .[0].Replacement=="False"' >/dev/null; then
  aws cloudformation delete-change-set --stack-name "$stack" --change-set-name "$change"
  echo "Unexpected directory stack changes. Nothing was applied." >&2
  exit 1
fi
aws cloudformation execute-change-set --stack-name "$stack" --change-set-name "$change"
aws cloudformation wait stack-update-complete --stack-name "$stack"
echo "Updated the $stage directory backup permissions"
