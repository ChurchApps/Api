# Sourced by the temporary transfer workflow.
outputs(){
  aws cloudformation describe-stacks --stack-name "$1" --query 'Stacks[0]' |
    jq -ce 'select(.EnableTerminationProtection and (.StackStatus=="CREATE_COMPLETE" or .StackStatus=="UPDATE_COMPLETE")) | .Outputs | map({key:.OutputKey,value:.OutputValue})|from_entries'
}
network=$(outputs "$store")
bucket=$(jq -er .Bucket <<<"$network")
rolling=$(outputs api-prod-church-rolling | jq -er .Bucket)
[[ $rolling == api-prod-church-rolling-428019619026-us-east-2 ]]
vpc=$(jq -er .Network <<<"$network")
subnet=$(jq -er .Private <<<"$network")
source=$(jq -er .WorkerGroup <<<"$network")
scope=${ACTION:-}
if [[ $scope == upgrade && ${TARGET:-registrations} != registrations ]]; then scope=dedicated-upgrade; fi
case $scope in
  dedicated-audit|dedicated-upgrade)
    case "$TARGET" in
      pilot) fn_worker=api-Prod-church-pilot; church=2ZSd14aDYE4; worker=$(outputs api-prod-single-church-access) ;;
      ironwood) fn_worker=api-Prod-ironwood-store; church=Hchi650pfrH; worker=$(outputs api-prod-ironwood-access) ;;
      *) exit 1 ;;
    esac ;;
  *) fn_worker=api-Prod-church-store; worker=$(outputs api-prod-registrations-access) ;;
esac
# Use only the boot console for the server key. Never log the console contents.
hostkey(){
  for option in --latest ""; do
    aws ec2 get-console-output --instance-id "$instance" ${option:+"$option"} --query Output --output text >"$dir/boot"
    if ! grep -q 'ssh-ed25519 ' "$dir/boot";then
      if base64 -d <"$dir/boot" >"$dir/raw" 2>/dev/null;then mv "$dir/raw" "$dir/boot";fi
    fi
    sed -nE 's/.*(ssh-ed25519 [a-zA-Z0-9+\/=]{68,80}).*/\1/p' "$dir/boot" | sort -u >"$dir/ed"
    if [[ $(wc -l <"$dir/ed") == 1 ]] && ssh-keygen -l -f "$dir/ed" >/dev/null;then
      echo "$instance $(cat "$dir/ed")" >"$dir/known_hosts"
      echo "Verified the private worker has a boot-pinned host key"
      return
    fi
    echo "Console markers: $(grep -c 'SSH HOST' "$dir/boot" || true) fingerprint records: $(grep -c 'SHA256:' "$dir/boot" || true)"
  done
  return 1
}
  group=$(jq -er .Group <<<"$worker")
  profile=$(jq -er .Profile <<<"$worker")
  [[ $group =~ ^sg-[a-f0-9]+$ && $group != "$source" ]]
  host=$(aws ec2 describe-instances --filters "Name=tag:Name,Values=$fn_worker" 'Name=instance-state-name,Values=running' --query 'Reservations[].Instances[]' |
    jq -ce --arg group "$group" --arg profile "$profile" --arg subnet "$subnet" 'select(length==1)|.[0]|
    select(.SubnetId==$subnet and .PublicIpAddress==null and .IamInstanceProfile.Arn==$profile and [.SecurityGroups[].GroupId]==[$group])')
  instance=$(jq -er .InstanceId <<<"$host")
  [[ $instance =~ ^i-[a-f0-9]+$ ]]
  hostkey

  ssh-keygen -q -t ed25519 -N '' -f "$dir/key"
stack="api-prod-inactive-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
aws cloudformation create-stack --stack-name "$stack" --template-body "file://$base/access.yaml" \
  --parameters "ParameterKey=Network,ParameterValue=$vpc" "ParameterKey=Private,ParameterValue=$subnet" "ParameterKey=Registrations,ParameterValue=$(jq -er .Group <<<"$worker")" \
  --timeout-in-minutes 10 --on-failure DELETE --query StackId --output text >"$dir/stack"


aws cloudformation wait stack-create-complete --stack-name "$stack"
endpoint=$(aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].Outputs[0].OutputValue' --output text)
[[ $endpoint =~ ^eice-[a-f0-9]+$ ]]
jq -nc --arg instance "$instance" --arg endpoint "$endpoint" --arg bucket "$bucket" --arg rolling "$rolling" '{instance:$instance,endpoint:$endpoint,bucket:$bucket,rolling:$rolling}' >"$dir/worker"
