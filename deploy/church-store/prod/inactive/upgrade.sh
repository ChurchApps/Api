#!/usr/bin/env bash
# Upgrade only the registration worker through temporary private access.
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
dir=$(mktemp -d)
cleanup(){
  local status=$?
  trap - EXIT INT TERM
  if [[ -s $dir/stack ]];then
    arn=$(cat "$dir/stack")
    if [[ $arn == "arn:aws:cloudformation:us-east-2:428019619026:stack/api-prod-inactive-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT/"* ]];then
      aws cloudformation delete-stack --stack-name "$arn" && aws cloudformation wait stack-delete-complete --stack-name "$arn" || status=1
    else status=1; fi
  fi
  rm -rf -- "$dir"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'echo "Transfer setup stopped at line $LINENO" >&2' ERR
store=api-prod-church-storage
base=deploy/church-store/prod/inactive
source "$base/access.sh"
tar czf "$dir/worker.tgz" -C "$base/../.." store.cjs lifecycle.cjs s3-backup.cjs
  aws ec2-instance-connect send-ssh-public-key --instance-id "$instance" --instance-os-user ec2-user \
    --ssh-public-key "file://$dir/key.pub" --query Success --output json |jq -e '.==true' >/dev/null
  {
    printf 'expected=%q\narchive=%q\nrolling=%q\nrelease=%q\n' "$(sha256sum "$dir/worker.tgz"|cut -d' ' -f1)" "$(base64 -w0 "$dir/worker.tgz")" "$rolling" "$GITHUB_SHA"
    cat "$base/update-service.sh"
  } | ssh -F /dev/null -T -i "$dir/key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes \
      -o "UserKnownHostsFile=$dir/known_hosts" -o GlobalKnownHostsFile=/dev/null -o HostKeyAlgorithms=ssh-ed25519 \
      -o "ProxyCommand=aws ec2-instance-connect open-tunnel --instance-id $instance --instance-connect-endpoint-id $endpoint --max-tunnel-duration 750" \
      -o ConnectTimeout=30 "ec2-user@$instance" 'sudo -n bash -se' | tee "$dir/installed"
    installed=$(sed -nE 's/^Installed release ([a-f0-9]{40})$/\1/p' "$dir/installed")
    [[ $installed =~ ^[a-f0-9]{40}$ ]]
    aws ec2 create-tags --resources "$instance" --tags "Key=Release,Value=$installed"
echo "Verified registration service upgrade"
