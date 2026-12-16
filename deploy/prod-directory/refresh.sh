#!/usr/bin/env bash
# Upgrade only the staged directory worker through temporary private access.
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
    if [[ $arn == "arn:aws:cloudformation:us-east-2:428019619026:stack/directory-maintenance-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT/"* ]];then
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

store=api-prod-directory
base=deploy/church-store/prod/inactive
resource(){
  aws cloudformation describe-stack-resource --stack-name "$store" --logical-resource-id "$1" --query StackResourceDetail.PhysicalResourceId --output text
}
instance=$(resource Worker)
subnet=$(resource Subnet)
group=$(resource WorkerGroup)
volume=$(resource Data)
vpc=$(aws ec2 describe-instances --instance-ids "$instance" --query 'Reservations[0].Instances[0]' |
  jq -er --arg group "$group" --arg subnet "$subnet" --arg volume "$volume" '
   select(.SubnetId==$subnet and .PublicIpAddress==null and .State.Name=="running" and [.SecurityGroups[].GroupId]==[$group] and
     any(.BlockDeviceMappings[]; .Ebs.VolumeId==$volume and .Ebs.DeleteOnTermination==false))|.VpcId')
# Use only the boot console for the server key. Never log the console contents.
hostkey(){
  : >"$dir/known_hosts"
  : >"$dir/pins"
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
    # While cloud-init waits for the final seed, ssh-keygen has reported
    # the host key fingerprints but cloud-init has not printed full keys.
    grep -Eo 'SHA256:[A-Za-z0-9+/]{43}' "$dir/boot" >>"$dir/pins" || true
  done
  test -s "$dir/pins"
}

hostkey
cat >"$dir/check-pin" <<'PIN'
#!/usr/bin/env bash
set -eu
[[ $1 == HOSTNAME && $2 =~ ^i-[0-9a-f]+$ && $3 == ssh-ed25519 ]] || exit 0
[[ $4 =~ ^SHA256:[A-Za-z0-9+/]{43}$ ]] || exit 1
grep -Fxq -- "$4" "$(dirname "$0")/pins" || exit 1
printf '%s %s %s\n' "$2" "$3" "$5"
PIN
chmod 700 "$dir/check-pin"
pin=()
if [[ ! -s $dir/known_hosts ]]; then
  pin=(-o "KnownHostsCommand=$dir/check-pin %I %H %t %f %K" -o FingerprintHash=sha256)
fi
ssh-keygen -q -t ed25519 -N '' -f "$dir/key"
stack="directory-maintenance-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
aws cloudformation create-stack --stack-name "$stack" --template-body "file://$base/access.yaml" \
  --parameters "ParameterKey=Network,ParameterValue=$vpc" "ParameterKey=Private,ParameterValue=$subnet" "ParameterKey=Registrations,ParameterValue=$group" \
  --timeout-in-minutes 10 --on-failure DELETE --query StackId --output text >"$dir/stack"


aws cloudformation wait stack-create-complete --stack-name "$stack"
endpoint=$(aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].Outputs[0].OutputValue' --output text)
[[ $endpoint =~ ^eice-[a-f0-9]+$ ]]

aws ec2-instance-connect send-ssh-public-key --instance-id "$instance" --instance-os-user ec2-user \
 --ssh-public-key "file://$dir/key.pub" --query Success --output json |jq -e '.==true' >/dev/null
file="$dir/worker.tgz"
tar -czf "$file" -C deploy/demo-directory worker.mjs gateway-host.mjs
{
  printf 'payload=%q\ndigest=%q\n' "$(base64 -w0 "$file")" "$(sha256sum "$file"|cut -d' ' -f1)"
  cat <<'REMOTE'
set -euo pipefail
umask 077
mountpoint -q /var/lib/directory
cd /opt/directory/deploy/demo-directory
grep -Eq '^DIRECTORY_PREFIX=bootstrap/[0-9a-f]{32}/test$' /etc/prod-directory
printf %s "$payload"|base64 -d >worker.next.tgz
echo "$digest  worker.next.tgz" |sha256sum --check -
mkdir -p next
tar -xzf worker.next.tgz -C next worker.mjs gateway-host.mjs
for file in worker.mjs gateway-host.mjs; do
  /opt/directory/node --check next/"$file"
  install -o root -g directory -m 0640 next/"$file" "$file"
done
rm -f worker.next.tgz next/{worker,gateway-host}.mjs
rmdir next
systemctl restart prod-directory
echo 'Restarted staged directory worker'
REMOTE
  } | ssh -F /dev/null "${pin[@]}" -T -i "$dir/key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes \
      -o "UserKnownHostsFile=$dir/known_hosts" -o GlobalKnownHostsFile=/dev/null -o HostKeyAlgorithms=ssh-ed25519 \
      -o "ProxyCommand=aws ec2-instance-connect open-tunnel --instance-id $instance --instance-connect-endpoint-id $endpoint --max-tunnel-duration 750" \
      -o ConnectTimeout=30 "ec2-user@$instance" 'sudo -n bash -se' | tee "$dir/installed"
