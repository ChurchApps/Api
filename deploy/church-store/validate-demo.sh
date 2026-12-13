#!/usr/bin/env bash
# Run the new code on a copy of the demo disk. Never change the attached volume,
# running worker, network routes or church registry during a load test.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
dir=$(mktemp -d)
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
prefix="church-validation/$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
cleanup() {
  if [[ ${helper:-} =~ ^i-[0-9a-f]+$ && $helper != "$worker" ]]; then
    aws ec2 terminate-instances --instance-ids "$helper" >/dev/null
    aws ec2 wait instance-terminated --instance-ids "$helper"
  fi
  for key in bundle.tgz metrics.json; do aws s3api delete-object --bucket "$bucket" --key "$prefix/$key" >/dev/null; done
  rm -rf -- "$dir"
}
trap cleanup EXIT
node --import tsx tools/church-store/demo-layout.ts "$dir/layout.json"
cp "$(command -v node)" "$dir/node"
tar -czf "$dir/bundle.tgz" deploy/church-store/{store,lifecycle,s3-backup,control,rehearse}.cjs tools/church-store/load.mjs -C "$dir" node layout.json
sha=$(sha256sum "$dir/bundle.tgz" |cut -d' ' -f1)
aws s3 cp "$dir/bundle.tgz" "s3://$bucket/$prefix/bundle.tgz" --only-show-errors
url=$(aws s3 presign "s3://$bucket/$prefix/bundle.tgz" --endpoint-url "https://s3.$AWS_REGION.amazonaws.com" --expires-in 900)
report=$(node --input-type=module - "$bucket" "$prefix/metrics.json" <<'JS'
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
const s3 = new S3Client({ region:"us-east-2", requestChecksumCalculation:"WHEN_REQUIRED" });
const [Bucket, Key] = process.argv.slice(2);
console.log(await getSignedUrl(s3, new PutObjectCommand({Bucket, Key}), {expiresIn:900}));
JS
)
echo "::add-mask::$url"
echo "::add-mask::$report"
{
  echo '#!/bin/bash'
  printf 'url=%q\nsha=%q\nreport=%q\n' "$url" "$sha" "$report"
  cat deploy/church-store/validate-instance.sh
} > "$dir/boot"
mapping=$(jq -nc --arg snapshot "$snapshot" '[
  {DeviceName:"/dev/xvda",Ebs:{Encrypted:true,VolumeSize:10,VolumeType:"gp3",DeleteOnTermination:true}},
  {DeviceName:"/dev/sdf",Ebs:{SnapshotId:$snapshot,VolumeType:"gp3",DeleteOnTermination:true}}]')
helper=$(aws ec2 run-instances --image-id "$(jq -er .ImageId <<<"$original")" --instance-type t3.micro \
  --subnet-id "$(jq -er .SubnetId <<<"$original")" --security-group-ids "$(jq -er '.SecurityGroups[0].GroupId' <<<"$original")" \
  --no-associate-public-ip-address --metadata-options HttpTokens=required --instance-initiated-shutdown-behavior terminate \
  --block-device-mappings "$mapping" --user-data "file://$dir/boot" \
  --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=api-demo-church-validation}]' \
  --query 'Instances[0].InstanceId' --output text)
for _ in {1..90}; do
  if aws s3api head-object --bucket "$bucket" --key "$prefix/metrics.json" >/dev/null 2>&1; then
    aws s3 cp "s3://$bucket/$prefix/metrics.json" "$dir/report" --only-show-errors
    if grep -axE 'failed on line [0-9]+' "$dir/report"; then exit 1; fi
    jq -ce 'select(.recovery and .restart and .churches==48 and .result.ok==500 and .sameChurchBurst.ok==100)' "$dir/report"
    exit 0
  fi
  sleep 5
done
echo "Demo validation returned no result"
exit 1
