#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
trap 'echo "Backup upgrade stopped at line $LINENO" >&2' ERR
base=deploy/church-store/prod/ironwood
store=api-prod-church-storage
access=api-prod-ironwood-access
outputs(){
  aws cloudformation describe-stacks --stack-name "$1" --query 'Stacks[0]' |
    jq -ce 'select(.EnableTerminationProtection and (.StackStatus=="CREATE_COMPLETE" or .StackStatus=="UPDATE_COMPLETE")) | .Outputs | map({key:.OutputKey,value:.OutputValue})|from_entries'
}
network=$(outputs "$store")
worker=$(outputs "$access")
vpc=$(jq -er .Network <<<"$network")
subnet=$(jq -er .Private <<<"$network")
bucket=$(jq -er .Bucket <<<"$network")
source=$(jq -er .WorkerGroup <<<"$network")
group=$(jq -er .Group <<<"$worker")
profile=$(jq -er .Profile <<<"$worker")
[[ $bucket =~ ^api-prod-church-storage-bucket-[a-z0-9]+$ && $group =~ ^sg-[a-f0-9]+$ && $group != "$source" ]]
host=$(aws ec2 describe-instances --filters 'Name=tag:Name,Values=api-Prod-ironwood-store' 'Name=instance-state-name,Values=running' --query 'Reservations[].Instances[]' |
  jq -ce --arg group "$group" --arg profile "$profile" --arg subnet "$subnet" 'select(length==1)|.[0]|
  select(.SubnetId==$subnet and .PublicIpAddress==null and .IamInstanceProfile.Arn==$profile and [.SecurityGroups[].GroupId]==[$group])')
id=$(jq -er .InstanceId <<<"$host")
[[ $id =~ ^i-[a-f0-9]+$ ]]
# Use only the boot console for the server key. Never log the console contents.
hostkey(){
  for option in --latest ""; do
    aws ec2 get-console-output --instance-id "$id" ${option:+"$option"} --query Output --output text >"$dir/boot"
    if ! grep -q 'ssh-ed25519 ' "$dir/boot";then
      if base64 -d <"$dir/boot" >"$dir/raw" 2>/dev/null;then mv "$dir/raw" "$dir/boot";fi
    fi
    sed -nE 's/.*(ssh-ed25519 [a-zA-Z0-9+\/=]{68,80}).*/\1/p' "$dir/boot" | sort -u >"$dir/ed"
    if [[ $(wc -l <"$dir/ed") == 1 ]] && ssh-keygen -l -f "$dir/ed" >/dev/null;then
      echo "$id $(cat "$dir/ed")" >"$dir/known_hosts"
      echo "Verified the private worker has a boot-pinned host key"
      return
    fi
    echo "Console markers: $(grep -c 'SSH HOST' "$dir/boot" || true) fingerprint records: $(grep -c 'SHA256:' "$dir/boot" || true)"
  done
  return 1
}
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
prepare(){
  hostkey
  update "$store" "$base/../storage.yaml" Artifacts
  # Keep legacy writes working until the private worker has confirmed a direct upload.
  sed '/^                Resource: !Sub .*\/production\//a\              - Effect: Allow\n                Action: s3:PutObject\n                Resource: !Sub \x27arn:aws:s3:::${Bucket}/staging/ironwood/churches/Hchi650pfrH/*.sqlite\x27' "$base/access.yaml" >"$dir/both.yaml"
  writer "$dir/both.yaml"
  [[ $(outputs "$store"|jq -Sc .) == $(jq -Sc . <<<"$network") && $(outputs "$access"|jq -Sc .) == $(jq -Sc . <<<"$worker") ]]
  echo "Verified both backup routes and unchanged worker and bucket identities"
}
[[ $1 == prepare ]]
prepare
