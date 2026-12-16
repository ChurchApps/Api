#!/usr/bin/env bash
# Reach one selected worker through temporary private access.
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
dir=$(mktemp -d)
cleanup(){
  local status=$?
  trap - EXIT INT TERM
  if [[ -s $dir/restore.json ]]; then
    node deploy/sqlite/relay-close.mjs restore "$dir" || status=1
  fi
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
if [[ $ACTION == upgrade ]]; then
  TARGET=${TARGET:-registrations}
  [[ $TARGET =~ ^(pilot|ironwood|registrations)$ ]]
  export TARGET
  prior=$(node deploy/sqlite/worker-health.mjs prior)
  [[ $prior =~ ^[a-f0-9]{40}$ ]]
  # A signed health response names the installed release. Verify its actual
  # files against the corresponding ancestor, never a hash supplied by the host.
  git merge-base --is-ancestor "$prior" "$GITHUB_SHA"
  files=(store.cjs lifecycle.cjs s3-backup.cjs automatic.cjs)
  if [[ $TARGET == registrations ]]; then files+=(archive.cjs); fi
  if [[ $TARGET == ironwood ]]; then files+=(ironwood.cjs); fi
  mkdir "$dir/package"
  for file in "${files[@]}"; do
    if [[ $file == automatic.cjs ]] && ! git cat-file -e "$prior:deploy/church-store/$file" 2>/dev/null; then
      [[ $prior == cb6f83a7b28ae69be33a9dbbae825653fdfa5b3f || $prior == 560fb6f6a477632ff207effa062b439454d4c235 ]]
      continue
    fi
    hash=$(git show "$prior:deploy/church-store/$file" | sha256sum | cut -d' ' -f1)
    printf '%s  %s\n' "$hash" "$file" >>"$dir/package/pinned"
  done
fi
source "$base/access.sh"
tunnel=750
remote(){
  aws ec2-instance-connect send-ssh-public-key --instance-id "$instance" --instance-os-user ec2-user \
    --ssh-public-key "file://$dir/key.pub" --query Success --output json |jq -e '.==true' >/dev/null || return 1
  {
    if [[ $ACTION == upgrade ]]; then
      [[ ${INDEX_PHASE:-canary} =~ ^(pause|canary|all)$ ]]
      printf 'prior=%q\nchurch=%q\n' "$prior" "${church:-}"
      printf 'recovery=%q\n' "$1"
      printf 'phase=%q\n' "${INDEX_PHASE:-canary}"
      printf 'expected=%q\narchive=%q\nrolling=%q\nrelease=%q\n' "$(sha256sum "$dir/worker.tgz"|cut -d' ' -f1)" "$(base64 -w0 "$dir/worker.tgz")" "$rolling" "$GITHUB_SHA"
      cat "$base/update-service.sh"
    elif [[ $ACTION == dedicated-audit || $ACTION == dedicated-upgrade ]];then
      printf 'church=%q\nserial=%q\noperation=%q\nbucket=%q\nrolling=%q\nrelease=%q\n' "$church" "${volume/-/}" "$ACTION" "$bucket" "$rolling" "$GITHUB_SHA"
      printf 'expected=%q\narchive=%q\n' "$(sha256sum "$dir/worker.tgz"|cut -d' ' -f1)" "$(base64 -w0 "$dir/worker.tgz")"
      cat "$base/dedicated.sh"
    elif [[ $ACTION == retention-audit || $ACTION == retention-prune ]];then
      printf 'serial=%q\noperation=%q\nexpected=%q\narchive=%q\n' "${volume/-/}" "$ACTION" "$(sha256sum "$dir/retention.tgz"|cut -d' ' -f1)" "$(base64 -w0 "$dir/retention.tgz")"
      cat "$base/retention.sh"
    else
      printf 'serial=%q\noperation=%q\n' "${volume/-/}" "$1"
      cat "$base/capacity.sh"
    fi
  } | ssh -F /dev/null -T -i "$dir/key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes \
      -o "UserKnownHostsFile=$dir/known_hosts" -o GlobalKnownHostsFile=/dev/null -o HostKeyAlgorithms=ssh-ed25519 \
      -o "ProxyCommand=aws ec2-instance-connect open-tunnel --instance-id $instance --instance-connect-endpoint-id $endpoint --max-tunnel-duration $tunnel" \
      -o ConnectTimeout=30 "ec2-user@$instance" 'sudo -n bash -se' | tee "$dir/installed"
}
if [[ $ACTION == capacity || $ACTION == grow || $ACTION == retention-audit || $ACTION == retention-prune ]];then
  volume=$(jq -er '.BlockDeviceMappings[]|select(.DeviceName=="/dev/sdf" and .Ebs.DeleteOnTermination==false)|.Ebs.VolumeId' <<<"$host")
  [[ $volume =~ ^vol-[a-f0-9]+$ ]]
  size=$(aws ec2 describe-volumes --volume-ids "$volume" --query 'Volumes[0]' |
    jq -er --arg id "$instance" 'select(.Encrypted and .VolumeType=="gp3" and .State=="in-use" and [.Attachments[].InstanceId]==[$id] and (.Size==64 or .Size==128))|.Size')
  if [[ $ACTION == retention-audit || $ACTION == retention-prune ]];then
    # Only inspect IDs with both checksum-backed rolling keys present. No object payloads or IDs in logs.
    for slot in churches weekly;do
      aws s3api list-objects-v2 --bucket "$rolling" --prefix "production/$slot/" --output json >"$dir/$slot.json"
    done
    node "$base/retention.cjs" inventory "$dir"
    cp "$base"/../../{lifecycle,s3-backup}.cjs "$base/retention.cjs" "$dir/"
    tar czf "$dir/retention.tgz" -C "$dir" paired.json lifecycle.cjs s3-backup.cjs retention.cjs
    tunnel=1500
    remote "$ACTION"
    exit 0
  fi
  remote inspect
  if [[ $ACTION == grow ]]; then
    if [[ $size == 64 ]];then
      aws ec2 modify-volume --volume-id "$volume" --size 128 --query VolumeModification |
        jq -e '.OriginalSize==64 and .TargetSize==128 and .TargetVolumeType=="gp3"' >/dev/null
    fi
    for i in {1..60};do
      state=$(aws ec2 describe-volumes-modifications --volume-ids "$volume" --query 'VolumesModifications[0].ModificationState' --output text)
      [[ $state == optimizing || $state == completed ]] && break
      [[ $state != failed ]]
      sleep 5
    done
    [[ $state == optimizing || $state == completed ]]
    remote grow
  fi
  exit 0
fi
if [[ $ACTION == dedicated-audit || $ACTION == dedicated-upgrade ]];then
  volume=$(jq -er '.BlockDeviceMappings[]|select(.DeviceName=="/dev/sdf" and .Ebs.DeleteOnTermination==false)|.Ebs.VolumeId' <<<"$host")
  [[ $volume =~ ^vol-[a-f0-9]+$ && $bucket =~ ^api-prod-church-storage-bucket-[a-z0-9]+$ ]]
  aws ec2 describe-volumes --volume-ids "$volume" --query 'Volumes[0]' |
    jq -e --arg id "$instance" '.Encrypted and .VolumeType=="gp3" and .State=="in-use" and [.Attachments[].InstanceId]==[$id] and .Size==16' >/dev/null
  [[ $(aws s3api get-bucket-versioning --bucket "$bucket" --query Status --output text) == Enabled ]]
  cp "$base"/../../{lifecycle,s3-backup,store,ironwood}.cjs "$base/dedicated.cjs" "$dir/"
  extra=()
  if [[ $TARGET == pilot ]];then
    # Only the original internal pilot needs v1 conversion. Keep it out of the current service.
    bash "$base/historical.sh" "$dir"
    extra=(historical.cjs)
  fi
  tar czf "$dir/worker.tgz" -C "$dir" store.cjs lifecycle.cjs s3-backup.cjs ironwood.cjs dedicated.cjs "${extra[@]}"
  node --import tsx "$base/dedicated-probe.mjs" "$church" "$rolling"
  remote "$ACTION"
  if [[ $ACTION == dedicated-upgrade ]];then
    installed=$(sed -nE 's/^Installed release ([a-f0-9]{40})$/\1/p' "$dir/installed")
    [[ $installed =~ ^[a-f0-9]{40}$ ]]
    node --import tsx "$base/dedicated-probe.mjs" "$church" "$rolling" "$installed"
    aws ec2 create-tags --resources "$instance" --tags "Key=Release,Value=$installed"
  fi
  exit 0
fi
[[ $ACTION == upgrade ]]
volume=$(jq -er '.BlockDeviceMappings[]|select(.DeviceName=="/dev/sdf" and .Ebs.DeleteOnTermination==false)|.Ebs.VolumeId' <<<"$host")
[[ $volume =~ ^vol-[a-f0-9]+$ ]]
aws ec2 describe-volumes --volume-ids "$volume" --query 'Volumes[0]' |
  jq -e --arg id "$instance" '.Encrypted and .VolumeType=="gp3" and .State=="in-use" and [.Attachments[].InstanceId]==[$id]' >/dev/null
if [[ $TARGET != registrations ]]; then
  node --import tsx "$base/dedicated-probe.mjs" "$church" "$rolling"
fi
tar czf "$dir/worker.tgz" -C "$base/../.." "${files[@]}" prod/inactive/idle.py -C "$dir/package" pinned
if [[ ${OPERATION:-} == index-recover || ${OPERATION:-} == index-enable-recover ]]; then
  [[ $STAGE == Prod && ( "$OPERATION:$INDEX_PHASE" == index-recover:canary || "$OPERATION:$INDEX_PHASE" == index-enable-recover:all ) ]]
  # A successful ordinary install, EIC error or worker preflight failure must
  # leave the relay untouched. Only a verified idle timeout is eligible.
  remote first || {
    code=$?
    [[ $code == 75 && $(tail -1 "$dir/installed") == "No quiet interval for worker restart" ]]
    node deploy/sqlite/relay-close.mjs begin "$dir"
    remote retry
    node deploy/sqlite/relay-close.mjs restore "$dir"
  }
else
  remote upgrade
fi
    installed=$(sed -nE 's/^Installed release ([a-f0-9]{40})$/\1/p' "$dir/installed")
    [[ $installed =~ ^[a-f0-9]{40}$ ]]
    aws ec2 create-tags --resources "$instance" --tags "Key=Release,Value=$installed"
if [[ $TARGET != registrations ]]; then
  node --import tsx "$base/dedicated-probe.mjs" "$church" "$rolling" "$installed"
fi
EXPECTED_WORKER="$installed" node deploy/sqlite/worker-health.mjs verify
echo "Verified $TARGET worker installation"
