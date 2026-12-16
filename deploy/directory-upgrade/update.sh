#!/usr/bin/env bash
# Deploy only directory worker source. The web release waits for relay health.
set -euo pipefail
umask 077
stage=${1:-}
mode=${2:-apply}
[[ $stage == prod || $stage == demo ]]
[[ $mode == rehearse || $mode == apply ]]
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $GITHUB_RUN_ID =~ ^[0-9]+$ && $GITHUB_RUN_ATTEMPT =~ ^[0-9]+$ ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
base=deploy/directory-upgrade
store=api-$stage-directory
stack="$store-update-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
dir=$(mktemp -d)
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ -s $dir/stack ]]; then
    arn=$(cat "$dir/stack")
    if [[ $arn == "arn:aws:cloudformation:us-east-2:428019619026:stack/$stack/"* ]]; then
      aws cloudformation delete-stack --stack-name "$arn" && aws cloudformation wait stack-delete-complete --stack-name "$arn" || status=1
    else status=1; fi
  fi
  rm -r -- "$dir"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'echo "Directory upgrade stopped at line $LINENO" >&2' ERR
node "$base/health.mjs" "$stage" before
# Package the exact committed sources checked by the release detector. Never
# include any database, environment file, dependency tree, key or certificate.
git show "HEAD:$base/sources.json" | jq -er '
  select(type=="array" and length>0 and (unique|length)==length and
    all(.[]; test("^((deploy/demo-directory|tools/shared-trial)/[a-z0-9-]+[.](mjs|json)|src/shared/infrastructure/demo/sqliteSql[.]ts)$")))
  | .[]' > "$dir/files"
mapfile -t files < "$dir/files"
git archive -o "$dir/update.tgz" HEAD -- "${files[@]}" "$base"/{install.sh,preflight.mjs,sources.json}
resource() {
  aws cloudformation describe-stack-resource --stack-name "${2:-$store}" --logical-resource-id "$1" --query StackResourceDetail.PhysicalResourceId --output text
}
instance=$(resource Worker)
volume=$(resource Data)
if [[ $stage == prod ]]; then
  subnet=$(resource Subnet)
  group=$(resource WorkerGroup)
else
  subnet=$(resource Private api-demo-church-store)
  group=$(resource WorkerGroup api-demo-church-store)
fi
[[ $instance =~ ^i-[0-9a-f]+$ && $subnet =~ ^subnet-[0-9a-f]+$ && $group =~ ^sg-[0-9a-f]+$ && $volume =~ ^vol-[0-9a-f]+$ ]]
vpc=$(aws ec2 describe-instances --instance-ids "$instance" --query 'Reservations[0].Instances[0]' |
  jq -er --arg group "$group" --arg subnet "$subnet" --arg volume "$volume" '
   select(.MetadataOptions.HttpTokens=="required" and .SubnetId==$subnet and .PublicIpAddress==null and .State.Name=="running" and [.SecurityGroups[].GroupId]==[$group] and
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
aws cloudformation create-stack --stack-name "$stack" --template-body "file://deploy/church-store/prod/inactive/access.yaml" \
  --parameters "ParameterKey=Network,ParameterValue=$vpc" "ParameterKey=Private,ParameterValue=$subnet" "ParameterKey=Registrations,ParameterValue=$group" \
  --timeout-in-minutes 10 --on-failure DELETE --query StackId --output text >"$dir/stack"


aws cloudformation wait stack-create-complete --stack-name "$stack"
endpoint=$(aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].Outputs[0].OutputValue' --output text)
[[ $endpoint =~ ^eice-[a-f0-9]+$ ]]

aws ec2-instance-connect send-ssh-public-key --instance-id "$instance" --instance-os-user ec2-user \
  --ssh-public-key "file://$dir/key.pub" --query Success --output json | jq -e '.==true' >/dev/null
# Run the host operation independently of the lifetime of the private tunnel.
ssh -F /dev/null "${pin[@]}" -T -i "$dir/key" -o IdentitiesOnly=yes \
  -o BatchMode=yes -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$dir/known_hosts" \
  -o GlobalKnownHostsFile=/dev/null -o HostKeyAlgorithms=ssh-ed25519 \
  -o "ProxyCommand=aws ec2-instance-connect open-tunnel --instance-id $instance --instance-connect-endpoint-id $endpoint --max-tunnel-duration 1500" \
  -o ConnectTimeout=30 -o ServerAliveInterval=30 "ec2-user@$instance" \
  "sudo -n bash -euc 'umask 077; temp=\$(mktemp -d /opt/directory-upgrade.XXXXXXXXXX); cd \"\$temp\"; tar -xzf - --no-same-owner; systemd-run --wait --quiet --collect --unit=$stack --working-directory=\"\$temp\" /bin/bash \"\$temp/deploy/directory-upgrade/install.sh\" $stage $mode $volume'" < "$dir/update.tgz"
phase=before
if [[ $mode == apply ]]; then phase=after; fi
node "$base/health.mjs" "$stage" "$phase"
echo "Directory $mode completed for $stage"
