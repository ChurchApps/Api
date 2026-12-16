#!/usr/bin/env bash
# Called only while all public demo Lambda handlers are fenced and drained.
set -Eeuo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REPOSITORY:-} == ChurchApps/Api && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ $GITHUB_RUN_ID =~ ^[0-9]+$ && $GITHUB_RUN_ATTEMPT =~ ^[0-9]+$ ]]
[[ $# == 0 || ( $# == 1 && $1 == restore ) ]]
stack=api-demo-church-store
prefix="shared-tenants/$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
dir=$(mktemp -d "$RUNNER_TEMP/shared-tenants-XXXXXX")
helper='' moved=false staged=false
output() {
  aws cloudformation describe-stacks --stack-name "$1" --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue | [0]" --output text
}
worker=$(output "$stack" Instance)
volume=$(output "$stack" DataVolume)
bucket=$(output api-demo-church-rolling Bucket)
[[ $worker =~ ^i-[a-f0-9]+$ && $volume =~ ^vol-[a-f0-9]+$ && $bucket =~ ^api-demo-church-rolling-[0-9]{12}-us-east-2$ ]]
attachment() {
  aws ec2 describe-volumes --volume-ids "$volume" --query 'Volumes[0]' |
    jq -e --arg id "$1" '.Encrypted and (.Attachments|length)==1 and (.Attachments[0] | .InstanceId==$id and .Device=="/dev/sdf" and .State=="attached" and .DeleteOnTermination==false)' >/dev/null
}
instance() { aws ec2 describe-instances --instance-ids "$1" --query 'Reservations[0].Instances[0]'; }
stop() {
  local state
  state=$(instance "$1" | jq -er .State.Name) || return
  case $state in
    stopped) return 0 ;;
    stopping) ;;
    running|pending) aws ec2 stop-instances --instance-ids "$1" >/dev/null || return ;;
    *) return 1 ;;
  esac
  aws ec2 wait instance-stopped --instance-ids "$1"
}
attach() {
  aws ec2 attach-volume --volume-id "$volume" --instance-id "$1" --device /dev/sdf >/dev/null || return
  for _ in {1..30}; do
    attachment "$1" && return 0
    sleep 2
  done
  return 1
}
detach() {
  attachment "$1" && [[ $(instance "$1" | jq -er .State.Name) == stopped ]] || return
  aws ec2 detach-volume --volume-id "$volume" --instance-id "$1" >/dev/null || return
  aws ec2 wait volume-available --volume-ids "$volume"
}
restore_volume() {
  [[ $moved == true ]] || return 0
  if [[ -n $helper ]] && attachment "$helper"; then
    stop "$helper" && detach "$helper" || return
  fi
  if ! attachment "$worker"; then
    aws ec2 wait volume-available --volume-ids "$volume" && attach "$worker" || return
  fi
  local state
  state=$(instance "$worker" | jq -er .State.Name) || return
  if [[ $state == stopped ]]; then
    aws ec2 start-instances --instance-ids "$worker" >/dev/null || return
  fi
  aws ec2 wait instance-running --instance-ids "$worker" && attachment "$worker" || return
  moved=false
}
cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  set +e
  if ! restore_volume; then
    echo "Could not return demo volume $volume to $worker. Helper $helper may still hold it." >&2
    rc=1
  elif [[ -n $helper ]]; then
    aws ec2 terminate-instances --instance-ids "$helper" >/dev/null || rc=1
    aws ec2 wait instance-terminated --instance-ids "$helper" || rc=1
  fi
  if [[ $staged == true ]]; then
    for key in input.tgz ready result.tgz; do
      aws s3api delete-object --bucket "$bucket" --key "$prefix/$key" >/dev/null || rc=1
    done
  fi
  rm -rf -- "$dir"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
if [[ ${1:-} == restore ]]; then
  helpers=$(aws ec2 describe-instances --filters "Name=tag:Maintenance,Values=$prefix" \
    'Name=tag:Name,Values=api-demo-shared-tenant-prepare' 'Name=instance-state-name,Values=pending,running,stopping,stopped' \
    --query 'Reservations[].Instances[]')
  jq -e 'length<=1 and all(.IamInstanceProfile == null)' <<<"$helpers" >/dev/null
  if [[ $(jq length <<<"$helpers") == 1 ]]; then
    helper=$(jq -er '.[0].InstanceId' <<<"$helpers")
    [[ $helper =~ ^i-[a-f0-9]+$ && $helper != "$worker" ]]
    moved=true
  fi
  staged=true
  exit 0
fi
wait_object() {
  for _ in {1..120}; do
    if aws s3api head-object --bucket "$bucket" --key "$prefix/$1" >/dev/null 2>&1; then return 0; fi
    local state
    state=$(instance "$helper" | jq -er .State.Name)
    [[ $state == pending || $state == running ]] || break
    sleep 3
  done
  echo "Tenant maintenance did not produce $1" >&2
  return 1
}
wait_worker() {
  for _ in {1..36}; do
    if aws lambda invoke --function-name "$stack" --cli-binary-format raw-in-base64-out \
      --payload '{"op":"health"}' "$dir/health.json" >/dev/null 2>&1 &&
      jq -e '.ok and .engine=="sqlite" and .rollingBackups and .schemaVersion>=2' "$dir/health.json" >/dev/null; then
      return 0
    fi
    sleep 5
  done
  echo 'Demo worker did not resume with rolling backup enabled' >&2
  return 1
}

node --import tsx tools/shared-trial/tenants.mjs audit
node --import tsx tools/shared-trial/tenants.mjs prepare "$dir/stage"
if jq -e '.candidates | length==0' "$dir/stage/plan.json" >/dev/null; then
  checksum=$(sha256sum "$dir/stage/plan.json" | cut -d' ' -f1)
  jq -n --arg sum "$checksum" '{plan:$sum,churches:[]}' >"$dir/stage/applied.json"
  node --import tsx tools/shared-trial/tenants.mjs publish "$dir/stage"
  exit 0
fi
[[ $(aws s3api get-bucket-versioning --bucket "$bucket" --query Status --output text) == None ]]
attachment "$worker"
instance "$worker" >"$dir/instance.json"
jq -e --arg stack "$stack" '.State.Name=="running" and any(.Tags[]; .Key=="aws:cloudformation:stack-name" and .Value==$stack)' "$dir/instance.json" >/dev/null
cp "$(command -v node)" "$dir/node"
tar -czf "$dir/input.tgz" tools/shared-trial/tenants-offline.mjs tools/church-store/transfer-core.mjs deploy/church-store/{lifecycle,s3-backup}.cjs -C "$dir" node stage
checksum=$(sha256sum "$dir/input.tgz" | cut -d' ' -f1)
staged=true
aws s3api put-object --bucket "$bucket" --key "$prefix/input.tgz" --body "$dir/input.tgz" --server-side-encryption AES256 >/dev/null
input_url=$(aws s3 presign "s3://$bucket/$prefix/input.tgz" --endpoint-url "https://s3.$AWS_REGION.amazonaws.com" --expires-in 1800)
mapfile -t urls < <(node --input-type=module - "$bucket" "$prefix" <<'JS'
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
const [Bucket, prefix] = process.argv.slice(2);
const client = new S3Client({ region: "us-east-2", requestChecksumCalculation: "WHEN_REQUIRED" });
for (const name of ["ready", "result.tgz"]) {
  console.log(await getSignedUrl(client, new PutObjectCommand({ Bucket, Key: prefix + "/" + name, ServerSideEncryption: "AES256" }), { expiresIn: 1800 }));
}
JS
)
[[ ${#urls[@]} == 2 ]]
for url in "$input_url" "${urls[@]}"; do echo "::add-mask::$url"; done
{
  echo '#!/bin/bash'
  printf 'input_url=%q\nchecksum=%q\nready_url=%q\nresult_url=%q\nserial=%q\n' "$input_url" "$checksum" "${urls[0]}" "${urls[1]}" "${volume//-/}"
  cat tools/shared-trial/tenants-instance.sh
} >"$dir/boot"
helper=$(aws ec2 run-instances --image-id "$(jq -er .ImageId "$dir/instance.json")" --instance-type t3.micro \
  --subnet-id "$(jq -er .SubnetId "$dir/instance.json")" --security-group-ids "$(jq -er '.SecurityGroups[0].GroupId' "$dir/instance.json")" \
  --no-associate-public-ip-address --metadata-options HttpTokens=required --instance-initiated-shutdown-behavior stop \
  --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"Encrypted":true,"DeleteOnTermination":true,"VolumeType":"gp3","VolumeSize":10}}]' \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=api-demo-shared-tenant-prepare},{Key=Maintenance,Value=$prefix}]" \
  --user-data "file://$dir/boot" --query 'Instances[0].InstanceId' --output text)
[[ $helper =~ ^i-[a-f0-9]+$ && $helper != "$worker" ]]
wait_object ready
moved=true
stop "$worker"
detach "$worker"
attach "$helper"
wait_object result.tgz
restore_volume
wait_worker
aws s3api get-object --bucket "$bucket" --key "$prefix/result.tgz" "$dir/result.tgz" >/dev/null
tar -xzf "$dir/result.tgz" -C "$dir/stage"
node --import tsx tools/shared-trial/tenants.mjs publish "$dir/stage"
