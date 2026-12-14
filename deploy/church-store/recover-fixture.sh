#!/usr/bin/env bash
# Recovery drill for one known, synthetic Browser Check church on a fixed demo backup.
# No instance role, no production connection, no access to the live data disk.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
printf '%s' "$RECIPIENT_CERT" | base64 -d | openssl x509 -out "$RUNNER_TEMP/public.pem"
openssl x509 -in "$RUNNER_TEMP/public.pem" -checkend 600 -noout
stack=api-demo-church-store
outputs=$(aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].Outputs')
worker=$(jq -er '.[]|select(.OutputKey=="Instance").OutputValue' <<<"$outputs")
volume=$(jq -er '.[]|select(.OutputKey=="DataVolume").OutputValue' <<<"$outputs")
snapshot=$(aws ec2 describe-snapshots --owner-ids self --filters "Name=volume-id,Values=$volume" \
  "Name=description,Values=Demo church files before membership upgrade 49145181041" \
  'Name=tag:Name,Values=api-demo-before-membership-upgrade' --query 'Snapshots' |
  jq -er 'select(length==1) | .[0] | select(.State=="completed" and .Encrypted) | .SnapshotId')
[[ $snapshot =~ ^snap-[0-9a-f]+$ ]]
original=$(aws ec2 describe-instances --instance-ids "$worker" --query 'Reservations[0].Instances[0]')
bucket=$(aws cloudformation describe-stack-resource --stack-name api-demo --logical-resource-id ServerlessDeploymentBucket --query StackResourceDetail.PhysicalResourceId --output text)
key="church-recovery/$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT/fixture.cms"
url=$(node --input-type=module - "$bucket" "$key" <<'JS'
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
const s3 = new S3Client({ region:"us-east-2", requestChecksumCalculation:"WHEN_REQUIRED" });
const [Bucket, Key] = process.argv.slice(2);
console.log(await getSignedUrl(s3, new PutObjectCommand({Bucket, Key}), {expiresIn:600}));
JS
)
echo "::add-mask::$url"
{
  echo '#!/bin/bash'
  printf 'url=%q\n' "$url"
  echo "cat >/tmp/recipient.pem <<'CERT'"
  cat "$RUNNER_TEMP/public.pem"
  echo CERT
  cat <<'INSTANCE'
set -euo pipefail
trap 'shutdown -h now' EXIT
trap 'curl -fsS --max-time 10 -X PUT --data-binary "Failed at boot line $LINENO" "$url" || true' ERR
umask 077
cd "$(mktemp -d)"
udevadm settle
# Only the cloned data disk has an XFS filesystem on the whole device.
mapfile -t disks < <(lsblk -dnpo NAME,TYPE,FSTYPE | awk '$2=="disk" && $3=="xfs" {print $1}')
[[ ${#disks[@]} == 1 ]]
mkdir recovery
mount -t xfs -o ro,norecovery,nouuid,nosuid,nodev,noexec "${disks[0]}" recovery
id=yLnZZtuftWI
for suffix in '' '-wal'; do
  src="recovery/$id.sqlite$suffix"
  if [[ -f $src && ! -L $src ]]; then cp "$src" "source.sqlite$suffix"; fi
done
umount recovery
python3 - <<'PY'
import sqlite3
source = sqlite3.connect('file:source.sqlite?mode=rw', uri=True)
assert source.execute("select church from manifest").fetchall() == [('yLnZZtuftWI',)]
prefix = 'membership_' if source.execute("select 1 from sqlite_schema where type='table' and name='membership_people'").fetchone() else ''
assert source.execute(f"select count(*) from {prefix}people").fetchone() == (1,)
assert source.execute(f"select count(*) from {prefix}customFields").fetchone() == (0,)
# Produce a standalone file, including any committed WAL pages, omitting unused pages.
source.execute("vacuum into 'fixture.sqlite'")
source.close()
check = sqlite3.connect('file:fixture.sqlite?mode=ro', uri=True)
assert check.execute("pragma integrity_check").fetchall() == [('ok',)]
check.close()
PY
openssl cms -encrypt -binary -aes-256-gcm -outform DER -in fixture.sqlite -out fixture.cms /tmp/recipient.pem
curl -fsS --max-time 60 --retry 3 -X PUT --data-binary @fixture.cms "$url"
INSTANCE
} > "$RUNNER_TEMP/boot"
mapping=$(jq -nc --arg snapshot "$snapshot" '[
  {DeviceName:"/dev/xvda",Ebs:{Encrypted:true,VolumeSize:10,VolumeType:"gp3",DeleteOnTermination:true}},
  {DeviceName:"/dev/sdf",Ebs:{SnapshotId:$snapshot,VolumeType:"gp3",DeleteOnTermination:true}}]')
cleanup() {
  aws s3api delete-object --bucket "$bucket" --key "$key" >/dev/null
  if [[ ${helper:-} =~ ^i-[0-9a-f]+$ && $helper != "$worker" ]]; then
    aws ec2 terminate-instances --instance-ids "$helper" >/dev/null
    aws ec2 wait instance-terminated --instance-ids "$helper"
  fi
}
trap cleanup EXIT
helper=$(aws ec2 run-instances --image-id "$(jq -er .ImageId <<<"$original")" --instance-type t3.micro \
  --subnet-id "$(jq -er .SubnetId <<<"$original")" --security-group-ids "$(jq -er '.SecurityGroups[0].GroupId' <<<"$original")" \
  --no-associate-public-ip-address --metadata-options HttpTokens=required --instance-initiated-shutdown-behavior terminate \
  --block-device-mappings "$mapping" --user-data "file://$RUNNER_TEMP/boot" \
  --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=api-demo-church-restore-test}]' \
  --query 'Instances[0].InstanceId' --output text)
for _ in {1..60}; do
  if aws s3api head-object --bucket "$bucket" --key "$key" >/dev/null 2>&1; then
    aws s3 cp "s3://$bucket/$key" "$RUNNER_TEMP/fixture.cms" --only-show-errors
    if grep -axE 'Failed at boot line [0-9]+' "$RUNNER_TEMP/fixture.cms"; then exit 1; fi
    openssl cms -inform DER -in "$RUNNER_TEMP/fixture.cms" -cmsout -noout
    echo "Verified encrypted fixture from the snapshot"
    exit 0
  fi
  sleep 5
done
echo "No encrypted test fixture received"
exit 1
