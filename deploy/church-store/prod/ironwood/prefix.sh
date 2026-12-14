#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
trap 'echo "Ironwood schema migration stopped at line $LINENO" >&2' ERR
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
upgrade(){
  hostkey
  local stack="api-prod-maintain-Hchi650pfrH-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
  local endpoint
  aws cloudformation create-stack --stack-name "$stack" --template-body "file://$base/maintenance.yaml" \
    --parameters "ParameterKey=Network,ParameterValue=$vpc" "ParameterKey=Private,ParameterValue=$subnet" "ParameterKey=Target,ParameterValue=$group" \
    --timeout-in-minutes 10 --on-failure DELETE --query StackId --output text >"$dir/stack"
  trap finishMaintenance EXIT
  aws cloudformation wait stack-create-complete --stack-name "$stack"
  endpoint=$(aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].Outputs[0].OutputValue' --output text)
  [[ $endpoint =~ ^eice-[a-f0-9]+$ ]]
  ssh-keygen -q -t ed25519 -N '' -f "$dir/key"
  aws ec2-instance-connect send-ssh-public-key --instance-id "$id" --instance-os-user ec2-user \
    --ssh-public-key "file://$dir/key.pub" --query Success --output json |jq -e '.==true' >/dev/null
  {
    printf 'expected=%q\narchive=%q\nbucket=%q\nrelease=%q\n' "$(sha256sum "$dir/app.tgz"|cut -d' ' -f1)" "$(base64 -w0 "$dir/app.tgz")" "$bucket" "$GITHUB_SHA"
    cat "$base/install-prefix.sh"
  } | ssh -F /dev/null -T -i "$dir/key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes \
      -o "UserKnownHostsFile=$dir/known_hosts" -o GlobalKnownHostsFile=/dev/null -o HostKeyAlgorithms=ssh-ed25519 \
      -o "ProxyCommand=aws ec2-instance-connect open-tunnel --instance-id $id --instance-connect-endpoint-id $endpoint --max-tunnel-duration 240" \
      -o ConnectTimeout=30 "ec2-user@$id" 'sudo -n bash -se'
  echo "Updated the dedicated Ironwood worker"
}
finishMaintenance(){
  local status=$?
  trap - EXIT
  local stack
  stack=$(cat "$dir/stack")
  rm -rf -- "$dir"
  [[ $stack == "arn:aws:cloudformation:us-east-2:428019619026:stack/api-prod-maintain-Hchi650pfrH-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT/"* ]]
  aws cloudformation delete-stack --stack-name "$stack"
  aws cloudformation wait stack-delete-complete --stack-name "$stack"
  echo "Removed temporary private maintenance access"
  exit "$status"
}

tar czf "$dir/app.tgz" -C deploy/church-store store.cjs lifecycle.cjs s3-backup.cjs ironwood.cjs -C prod/ironwood prefix.cjs
upgrade
