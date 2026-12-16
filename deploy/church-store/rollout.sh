#!/usr/bin/env bash
# Run from the repository root. Prepare an OS disk in parallel with the live
# worker, swap only the boot disk, and retain the old boot disk for rollback.
set -Eeuo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
stack=api-demo-church-store
dir="$RUNNER_TEMP/worker-release"
mkdir -p "$dir"
prefix="church-rollout/$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
outputs() { aws cloudformation describe-stacks --stack-name "$1" --query 'Stacks[0].Outputs' | jq -er 'map({key:.OutputKey,value:.OutputValue})|from_entries'; }
store=$(outputs "$stack")
worker=$(jq -er .Instance <<<"$store")
volume=$(jq -er .DataVolume <<<"$store")
instance() { aws ec2 describe-instances --instance-ids "$worker" --query 'Reservations[0].Instances[0]'; }
disk() { aws ec2 describe-volumes --volume-ids "$1" --query 'Volumes[0]'; }
attached() {
  disk "$volume" | jq -e --arg id "$worker" '.Encrypted and (.Attachments|length==1) and
    (.Attachments[0]|.InstanceId==$id and .Device=="/dev/sdf" and .DeleteOnTermination==false and .State=="attached")' >/dev/null
}
health() {
  aws lambda invoke --function-name "$stack" --cli-binary-format raw-in-base64-out --payload '{"op":"health"}' "$dir/check" >/dev/null &&
    jq -e '.ok and .engine=="sqlite" and .version==1' "$dir/check" >/dev/null
}
stop_worker() {
  if [[ $(instance | jq -er .State.Name) == running ]]; then aws ec2 stop-instances --instance-ids "$worker" >/dev/null; fi
  aws ec2 wait instance-stopped --instance-ids "$worker"
}
start_worker() {
  aws ec2 start-instances --instance-ids "$worker" >/dev/null
  aws ec2 wait instance-running --instance-ids "$worker"
  for _ in {1..30}; do
    if attached && health; then return 0; fi
    sleep 4
  done
  return 1
}
detach_root() {
  [[ $(instance | jq -er .State.Name) == stopped && "$1" != "$volume" ]]
  disk "$1" | jq -e --arg id "$worker" '.Attachments[0]|.InstanceId==$id and .Device=="/dev/xvda"' >/dev/null
  aws ec2 detach-volume --volume-id "$1" --instance-id "$worker" >/dev/null
  aws ec2 wait volume-available --volume-ids "$1"
}
attach_root() {
  [[ "$1" != "$volume" ]]
  aws ec2 attach-volume --volume-id "$1" --device /dev/xvda --instance-id "$worker" >/dev/null
  aws ec2 wait volume-in-use --volume-ids "$1"
  for _ in {1..30}; do
    if disk "$1" | jq -e '.Attachments[0].State=="attached"' >/dev/null; then return 0; fi
    sleep 2
  done
  return 1
}
bucket=$(aws cloudformation describe-stack-resource --stack-name api-demo --logical-resource-id ServerlessDeploymentBucket --query StackResourceDetail.PhysicalResourceId --output text)
original=$(instance)
jq -e --arg stack "$stack" '.RootDeviceName=="/dev/xvda" and (.Tags|any(.Key=="aws:cloudformation:stack-name" and .Value==$stack))' <<<"$original" >/dev/null
update_bridge() {
  aws lambda update-function-configuration --function-name "$stack" --environment "file://$dir/$1.json" >/dev/null
  aws lambda wait function-updated-v2 --function-name "$stack"
  aws lambda update-function-code --function-name "$stack" --zip-file "fileb://$dir/$1.zip" >/dev/null
  aws lambda wait function-updated-v2 --function-name "$stack"
}
if [[ ${1:-} == cleanup ]]; then
  trap 'rm -f "$dir"/{previous.json,private.json,client.key,boot}' EXIT
  if [[ -f $dir/switch && ! -f $dir/online ]]; then
    old=$(cat "$dir/old")
    new=$(cat "$dir/new")
    echo "Restoring the previous demo boot disk"
    stop_worker
    if disk "$new" | jq -e --arg id "$worker" '.Attachments[0].InstanceId==$id' >/dev/null; then detach_root "$new"; fi
    if ! disk "$old" | jq -e --arg id "$worker" '.Attachments[0].InstanceId==$id' >/dev/null; then
      aws ec2 wait volume-available --volume-ids "$old"
      attach_root "$old"
    fi
    if [[ -f $dir/router-change ]]; then update_bridge previous; fi
    start_worker
    echo "Previous demo worker online"
  fi
  if [[ -s $dir/helper ]]; then
    helper=$(cat "$dir/helper")
    [[ $helper =~ ^i-[0-9a-f]+$ && $helper != "$worker" ]]
    aws ec2 terminate-instances --instance-ids "$helper" >/dev/null
    aws ec2 wait instance-terminated --instance-ids "$helper"
  fi
  # Only discard an unattached installer clone that was never booted.
  if [[ -s $dir/new && ! -f $dir/switch ]]; then
    new=$(cat "$dir/new")
    [[ $new =~ ^vol-[0-9a-f]+$ && $new != "$volume" && $new != "$(cat "$dir/old")" ]]
    aws ec2 wait volume-available --volume-ids "$new"
    disk "$new" | jq -e --arg run "$prefix" '(.Attachments|length)==0 and (.Tags|any(.Key=="Installer" and .Value==$run))' >/dev/null
    aws ec2 delete-volume --volume-id "$new"
  fi
  for object in status bundle.tgz; do aws s3api delete-object --bucket "$bucket" --key "$prefix/$object" >/dev/null; done
  if [[ -s $dir/os-snapshot ]]; then
    aws ec2 wait snapshot-completed --snapshot-ids "$(cat "$dir/os-snapshot")"
    aws ec2 delete-snapshot --snapshot-id "$(cat "$dir/os-snapshot")"
  fi
  if [[ -s $dir/safety ]]; then
    aws ec2 wait snapshot-completed --snapshot-ids "$(cat "$dir/safety")"
    echo "Verified the pre-release data snapshot"
  fi
  exit 0
fi
attached
health
[[ $(aws lambda get-function-configuration --function-name api-demo-web --query Environment.Variables.STAGE --output text) == demo ]]
aws cloudformation deploy --stack-name api-demo-church-rolling --template-file deploy/church-store/rolling.yaml \
  --parameter-overrides Stage=demo --no-fail-on-empty-changeset
rolling=$(outputs api-demo-church-rolling | jq -er .Bucket)
[[ $rolling =~ ^api-demo-church-rolling-[0-9]{12}-us-east-2$ ]]
aws cloudformation deploy --stack-name api-demo-church-backups --template-file deploy/church-store/backups.yaml \
  --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset --tags Environment=demo
config=$(outputs api-demo-church-backups)
backups=$(jq -er .Bucket <<<"$config")
profile=$(jq -er .Profile <<<"$config")
[[ $backups == api-demo-church-backups-* ]]
echo "STORE_S3_BUCKET=$backups" >> "$GITHUB_ENV"
echo "STORE_ROLLING_BUCKET=$rolling" >> "$GITHUB_ENV"
if [[ $(jq -r '.IamInstanceProfile.Arn // ""' <<<"$original") == "" ]]; then
  aws ec2 associate-iam-instance-profile --instance-id "$worker" --iam-instance-profile "Arn=$profile" >/dev/null
else
  [[ $(jq -er .IamInstanceProfile.Arn <<<"$original") == "$profile" ]]
fi
if jq -e --arg sha "$GITHUB_SHA" '.release==$sha and .offsite and .rollingBackups and .mtls' "$dir/check" >/dev/null; then
  echo 'Demo worker already current'
  exit 0
fi
old=$(jq -er '.BlockDeviceMappings[]|select(.DeviceName=="/dev/xvda")|.Ebs.VolumeId' <<<"$original")
echo "$old" >"$dir/old"
disk "$old" | jq -e '.Encrypted' >/dev/null
node --import tsx tools/church-store/demo-layout.ts "$dir/layout.json"
cp "$(command -v node)" "$dir/node"
# Keep the rollback package and Lambda environment on this private runner only.
aws lambda get-function-configuration --function-name "$stack" --query Environment > "$dir/previous.json"
jq -e --arg ip "$(jq -er .PrivateIpAddress <<<"$original")" '.Variables.WORKER_IP==$ip' "$dir/previous.json" >/dev/null
location=$(aws lambda get-function --function-name "$stack" --query Code.Location --output text)
curl -fs --proto '=https' "$location" -o "$dir/previous.zip"
unzip -tq "$dir/previous.zip" >/dev/null
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 \
  -subj /CN=router.demo.internal -addext extendedKeyUsage=clientAuth -keyout "$dir/client.key" -out "$dir/client.pem"
cp deploy/church-store/bridge.cjs "$dir/index.js"
(cd "$dir" && chmod 0644 index.js && zip -q private.zip index.js)
tar czf "$dir/bundle.tgz" -C deploy/church-store store.cjs lifecycle.cjs s3-backup.cjs automatic.cjs archive.cjs control.cjs rehearsal.cjs -C "$dir" node layout.json client.pem
sha=$(sha256sum "$dir/bundle.tgz" | cut -d' ' -f1)
aws s3 cp "$dir/bundle.tgz" "s3://$bucket/$prefix/bundle.tgz" --only-show-errors
url=$(aws s3 presign "s3://$bucket/$prefix/bundle.tgz" --endpoint-url "https://s3.$AWS_REGION.amazonaws.com" --expires-in 1800)
report=$(node --input-type=module - "$bucket" "$prefix/status" <<'JS'
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
const s3 = new S3Client({ region:"us-east-2", requestChecksumCalculation:"WHEN_REQUIRED" });
const [Bucket, Key] = process.argv.slice(2);
console.log(await getSignedUrl(s3, new PutObjectCommand({Bucket, Key}), {expiresIn:1800}));
JS
)
echo "::add-mask::$url"
echo "::add-mask::$report"
echo "Preparing a clone of the encrypted operating system disk"
aws ec2 create-snapshot --volume-id "$old" --description "Temporary demo OS clone $prefix" --query SnapshotId --output text >"$dir/os-snapshot"
snap=$(cat "$dir/os-snapshot")
aws ec2 wait snapshot-completed --snapshot-ids "$snap"
aws ec2 create-volume --snapshot-id "$snap" --volume-type gp3 --availability-zone "$(jq -er .Placement.AvailabilityZone <<<"$original")" \
  --tag-specifications "ResourceType=volume,Tags=[{Key=Name,Value=api-demo-worker-root},{Key=Release,Value=$GITHUB_SHA},{Key=Installer,Value=$prefix}]" --query VolumeId --output text >"$dir/new"
new=$(cat "$dir/new")
aws ec2 wait volume-available --volume-ids "$new"
{
  echo '#!/bin/bash'
  printf 'url=%q\nsha=%q\nstatus_url=%q\nbackups=%q\nrolling=%q\nrelease=%q\nserial=%q\n' \
    "$url" "$sha" "$report" "$backups" "$rolling" "$GITHUB_SHA" "${new//-/}"
  cat deploy/church-store/install-worker.sh
} >"$dir/boot"
aws ec2 run-instances --image-id "$(jq -er .ImageId <<<"$original")" --instance-type t3.micro \
  --subnet-id "$(jq -er .SubnetId <<<"$original")" --security-group-ids "$(jq -er '.SecurityGroups[0].GroupId' <<<"$original")" \
  --no-associate-public-ip-address --metadata-options HttpTokens=required,HttpPutResponseHopLimit=1,InstanceMetadataTags=disabled --instance-initiated-shutdown-behavior stop \
  --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"Encrypted":true,"VolumeSize":10,"VolumeType":"gp3","DeleteOnTermination":true}}]' \
  --user-data "file://$dir/boot" --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=api-demo-os-installer},{Key=Maintenance,Value=$prefix}]" \
  --query 'Instances[0].InstanceId' --output text >"$dir/helper"
helper=$(cat "$dir/helper")
aws ec2 wait instance-running --instance-ids "$helper"
aws ec2 attach-volume --volume-id "$new" --instance-id "$helper" --device /dev/sdg >/dev/null
aws ec2 wait instance-stopped --instance-ids "$helper"
aws s3 cp "s3://$bucket/$prefix/status" "$dir/status" --only-show-errors
if ! openssl x509 -in "$dir/status" -noout -checkend 2592000 >/dev/null 2>&1; then
  # Only report the installer line number, never the status object or boot log.
  if grep -Eqx 'rehearsal (fixture|concurrent-write|idle-upgrade|restore|startup) exit [0-9]{1,3} counters( [0-9]{1,8}){7} worker( [0-9]{1,8}){4}' "$dir/status"; then
    grep -Ex 'rehearsal (fixture|concurrent-write|idle-upgrade|restore|startup) exit [0-9]{1,3} counters( [0-9]{1,8}){7} worker( [0-9]{1,8}){4}' "$dir/status" >&2
  elif grep -Eqx 'failed at line [0-9]{1,4}' "$dir/status"; then
    grep -Ex 'failed at line [0-9]{1,4}' "$dir/status" >&2
  fi
  echo "Demo OS installer did not report readiness" >&2
  exit 1
fi
jq --rawfile client "$dir/client.pem" --rawfile key "$dir/client.key" --rawfile server "$dir/status" \
  '{Variables:(.Variables + {WORKER_TLS:({client:$client,key:$key,server:$server}|tojson)})}' "$dir/previous.json" > "$dir/private.json"
aws ec2 detach-volume --volume-id "$new" --instance-id "$helper" >/dev/null
aws ec2 wait volume-available --volume-ids "$new"
attached
echo 'Switching the demo worker OS disk. The church data disk remains mounted on the same instance.'
touch "$dir/switch"
stop_worker
aws ec2 create-snapshot --volume-id "$volume" --description "Demo SQLite files before release $GITHUB_SHA" --query SnapshotId --output text >"$dir/safety"
detach_root "$old"
attach_root "$new"
touch "$dir/router-change"
update_bridge private
start_worker
jq -e --arg sha "$GITHUB_SHA" '.release==$sha and .offsite and .rollingBackups and .mtls' "$dir/check"
touch "$dir/online"
echo "Upgraded demo worker. Previous boot disk $old retained for rollback."
