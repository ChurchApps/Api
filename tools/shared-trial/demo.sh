#!/usr/bin/env bash
# Synthetic workload on a disposable demo instance. No attached church data or role.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
dir=$(mktemp -d)
stack=api-demo-church-store
outputs=$(aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].Outputs')
worker=$(jq -er '.[]|select(.OutputKey=="Instance").OutputValue' <<<"$outputs")
original=$(aws ec2 describe-instances --instance-ids "$worker" --query 'Reservations[0].Instances[0]')
bucket=$(aws cloudformation describe-stack-resource --stack-name api-demo --logical-resource-id ServerlessDeploymentBucket --query StackResourceDetail.PhysicalResourceId --output text)
prefix="shared-trial/$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
cleanup() {
  if [[ ${helper:-} =~ ^i-[0-9a-f]+$ && $helper != "$worker" ]]; then
    aws ec2 terminate-instances --instance-ids "$helper" >/dev/null
    aws ec2 wait instance-terminated --instance-ids "$helper"
  fi
  for key in bundle.tgz metrics.json; do aws s3api delete-object --bucket "$bucket" --key "$prefix/$key" >/dev/null; done
  rm -rf -- "$dir"
}
trap cleanup EXIT
cp "$(command -v node)" "$dir/node"
tar -czf "$dir/bundle.tgz" tools/shared-trial/load.mjs -C "$dir" node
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
  cat tools/shared-trial/instance.sh
} > "$dir/boot"
mapping='[{"DeviceName":"/dev/xvda","Ebs":{"Encrypted":true,"VolumeSize":10,"VolumeType":"gp3","DeleteOnTermination":true}}]'
helper=$(aws ec2 run-instances --image-id "$(jq -er .ImageId <<<"$original")" --instance-type t3.medium \
  --subnet-id "$(jq -er .SubnetId <<<"$original")" --security-group-ids "$(jq -er '.SecurityGroups[0].GroupId' <<<"$original")" \
  --no-associate-public-ip-address --metadata-options HttpTokens=required --instance-initiated-shutdown-behavior terminate \
  --block-device-mappings "$mapping" --user-data "file://$dir/boot" \
  --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=api-demo-shared-trial}]' \
  --query 'Instances[0].InstanceId' --output text)
for _ in {1..90}; do
  if aws s3api head-object --bucket "$bucket" --key "$prefix/metrics.json" >/dev/null 2>&1; then
    aws s3 cp "s3://$bucket/$prefix/metrics.json" "$dir/report" --only-show-errors
    if grep -axE 'failed on line [0-9]+' "$dir/report"; then exit 1; fi
    jq -ce 'select(.churches==15000 and .verifiedWrites==3600 and (.results|length)==8 and (.results|all(.errors==0))) | .results[]|{engine,parallel,writePercent,n,errors,busy,ops,p50,p95,p99,max,read95,write95}' "$dir/report"
    exit 0
  fi
  sleep 5
done
echo "Demo validation returned no result"
exit 1
