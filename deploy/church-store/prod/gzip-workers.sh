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
rolling=$(outputs api-prod-church-rolling | jq -er .Bucket)
[[ $rolling == api-prod-church-rolling-428019619026-us-east-2 ]]
vpc=$(jq -er .Network <<<"$network")
subnet=$(jq -er .Private <<<"$network")
source=$(jq -er .WorkerGroup <<<"$network")
target=$(outputs api-prod-ironwood-access)
pilot=$(outputs api-prod-single-church-access)
registrations=$(outputs api-prod-registrations-access)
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
update_worker(){
  local church=$1 fn=$2 worker=$3 profile group host id
  group=$(jq -er .Group <<<"$worker")
  profile=$(jq -er .Profile <<<"$worker")
  [[ $group =~ ^sg-[a-f0-9]+$ && $group != "$source" ]]
  host=$(aws ec2 describe-instances --filters "Name=tag:Name,Values=$fn" 'Name=instance-state-name,Values=running' --query 'Reservations[].Instances[]' |
    jq -ce --arg group "$group" --arg profile "$profile" --arg subnet "$subnet" 'select(length==1)|.[0]|
    select(.SubnetId==$subnet and .PublicIpAddress==null and .IamInstanceProfile.Arn==$profile and [.SecurityGroups[].GroupId]==[$group])')
  id=$(jq -er .InstanceId <<<"$host")
  [[ $id =~ ^i-[a-f0-9]+$ ]]
  hostkey
  rm -f "$dir/key" "$dir/key.pub"
  ssh-keygen -q -t ed25519 -N '' -f "$dir/key"
  aws ec2-instance-connect send-ssh-public-key --instance-id "$id" --instance-os-user ec2-user \
    --ssh-public-key "file://$dir/key.pub" --query Success --output json |jq -e '.==true' >/dev/null
  {
    printf 'expected=%q\narchive=%q\nchurch=%q\nrolling=%q\nrelease=%q\n' "$(sha256sum "$dir/worker.tgz"|cut -d' ' -f1)" "$(base64 -w0 "$dir/worker.tgz")" "$church" "$rolling" "$GITHUB_SHA"
    cat "$base/install-gzip.sh"
  } | ssh -F /dev/null -T -i "$dir/key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes \
      -o "UserKnownHostsFile=$dir/known_hosts" -o GlobalKnownHostsFile=/dev/null -o HostKeyAlgorithms=ssh-ed25519 \
      -o "ProxyCommand=aws ec2-instance-connect open-tunnel --instance-id $id --instance-connect-endpoint-id $endpoint --max-tunnel-duration 240" \
      -o ConnectTimeout=30 "ec2-user@$id" 'sudo -n bash -se' | tee "$dir/installed"
  if [[ $church == registrations ]]; then
    local installed
    installed=$(sed -nE 's/^Installed release ([a-f0-9]{40})$/\1/p' "$dir/installed")
    [[ $installed =~ ^[a-f0-9]{40}$ ]]
    aws ec2 create-tags --resources "$id" --tags "Key=Release,Value=$installed"
  fi
  echo "Verified production uploader on $fn"
}
finishMaintenance(){
  local status=$?
  trap - EXIT
  local stack
  stack=$(cat "$dir/stack")
  rm -rf -- "$dir"
  [[ $stack == "arn:aws:cloudformation:us-east-2:428019619026:stack/api-prod-gzip-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT/"* ]]
  aws cloudformation delete-stack --stack-name "$stack"
  aws cloudformation wait stack-delete-complete --stack-name "$stack"
  echo "Removed temporary private maintenance access"
  exit "$status"
}
tar czf "$dir/worker.tgz" -C "$base/.." store.cjs lifecycle.cjs s3-backup.cjs
stack="api-prod-gzip-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
aws cloudformation create-stack --stack-name "$stack" --template-body "file://$base/gzip-access.yaml" \
  --parameters "ParameterKey=Network,ParameterValue=$vpc" "ParameterKey=Private,ParameterValue=$subnet" "ParameterKey=Target,ParameterValue=$(jq -er .Group <<<"$target")" "ParameterKey=Pilot,ParameterValue=$(jq -er .Group <<<"$pilot")" "ParameterKey=Registrations,ParameterValue=$(jq -er .Group <<<"$registrations")" \
  --timeout-in-minutes 10 --on-failure DELETE --query StackId --output text >"$dir/stack"
trap finishMaintenance EXIT
trap 'exit 130' INT TERM HUP
aws cloudformation wait stack-create-complete --stack-name "$stack"
endpoint=$(aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].Outputs[0].OutputValue' --output text)
[[ $endpoint =~ ^eice-[a-f0-9]+$ ]]
update_worker 2ZSd14aDYE4 api-Prod-church-pilot "$pilot"
update_worker Hchi650pfrH api-Prod-ironwood-store "$target"
update_worker registrations api-Prod-church-store "$registrations"
