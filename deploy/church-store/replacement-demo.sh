#!/usr/bin/env bash
# GitHub demo only. Restore exactly one synthetic S3 snapshot onto fresh encrypted EBS.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_RUN_ID:-} =~ ^[0-9]+$ && ${GITHUB_RUN_ATTEMPT:-} =~ ^[0-9]+$ ]]
[[ ${STORE_S3_BUCKET:-} =~ ^api-demo-church-backups-[a-z0-9-]+$ ]]
[[ -f ${RUNNER_TEMP:?}/replacement.json ]]
umask 077
dir=$(mktemp -d)
stack=api-demo-church-store
request="replacement-$(openssl rand -hex 12)"
prefix="church-replacement/$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT/$request"
cleanup() {
  local status=$? launched=() instance matches
  trap - EXIT INT TERM
  set +e
  if [[ ${launch_attempted:-} == true ]]; then
    if [[ ${helper:-} =~ ^i-[0-9a-f]+$ && $helper != "$worker" ]]; then
      launched=("$helper")
    elif matches=$(aws ec2 describe-instances --filters "Name=client-token,Values=$request" \
      --query 'Reservations[].Instances[].InstanceId' --output json); then
      mapfile -t launched < <(jq -r '.[]' <<<"$matches")
    else
      echo 'Could not check for an instance created by this replacement run' >&2
      status=1
    fi
    for instance in "${launched[@]}"; do
      if [[ $instance =~ ^i-[0-9a-f]+$ && $instance != "$worker" ]]; then
        aws ec2 terminate-instances --instance-ids "$instance" >/dev/null &&
          aws ec2 wait instance-terminated --instance-ids "$instance" || status=1
      fi
    done
  fi
  if [[ ${uploaded:-} == true ]]; then
    for file in bundle.tgz report.json; do
      aws s3api delete-object --bucket "$bucket" --key "$prefix/$file" >/dev/null || status=1
    done
  fi
  rm -rf -- "$dir"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

jq -ec '{church,key,sha256,timeId,rolePermissionId,memberPermissionId}' "$RUNNER_TEMP/replacement.json" > "$dir/receipt.json"
node -e '
  if (process.versions.node.split(".")[0] !== "24" || process.arch !== "x64") throw Error("Use x64 Node 24");
  const { checkReceipt } = require("./deploy/church-store/replacement-check.cjs");
  checkReceipt(require(process.argv[1]));
' "$dir/receipt.json"
key=$(jq -er .key "$dir/receipt.json")
church=$(jq -er .church "$dir/receipt.json")
snapshot_sha=$(jq -er .sha256 "$dir/receipt.json")
aws s3api head-object --bucket "$STORE_S3_BUCKET" --key "$key" >/dev/null

stack_resource() {
  aws cloudformation describe-stack-resource --stack-name "$stack" --logical-resource-id "$1" \
    --query StackResourceDetail.PhysicalResourceId --output text
}
worker=$(stack_resource Worker)
artifact_endpoint=$(stack_resource Artifacts)
group=$(stack_resource WorkerGroup)
router=$(stack_resource RouterGroup)
subnet=$(stack_resource Private)
vpc=$(stack_resource Network)
[[ $worker =~ ^i-[0-9a-f]+$ && $artifact_endpoint =~ ^vpce-[0-9a-f]+$ ]]
[[ $group =~ ^sg-[0-9a-f]+$ && $router =~ ^sg-[0-9a-f]+$ && $subnet =~ ^subnet-[0-9a-f]+$ && $vpc =~ ^vpc-[0-9a-f]+$ ]]
original=$(aws ec2 describe-instances --instance-ids "$worker" --query 'Reservations[0].Instances[0]')
image=$(jq -er --arg vpc "$vpc" --arg subnet "$subnet" --arg group "$group" '
  select(.VpcId==$vpc and .SubnetId==$subnet and ([.SecurityGroups[].GroupId]==[$group])) | .ImageId
' <<<"$original")
[[ $image =~ ^ami-[0-9a-f]+$ ]]
root_device=$(aws ec2 describe-images --image-ids "$image" --query 'Images[0]' |
  jq -er 'select(.Architecture=="x86_64" and .RootDeviceType=="ebs" and (.BlockDeviceMappings | length)==1) | .RootDeviceName')
[[ $root_device =~ ^/dev/(xvd|sd)[a-z]+$ && $root_device != /dev/sdf ]]

# The demo route table reaches only its own VPC and the regional S3 gateway.
aws ec2 describe-route-tables --filters "Name=association.subnet-id,Values=$subnet" --query 'RouteTables' |
  jq -e --arg vpc "$vpc" --arg endpoint "$artifact_endpoint" '
    length==1 and .[0].VpcId==$vpc and
    (.[0].Routes | length==2 and all(.State=="active" and
      (.GatewayId=="local" or (.GatewayId==$endpoint and (.DestinationPrefixListId | startswith("pl-"))))) and
      any(.GatewayId==$endpoint))
  ' >/dev/null
aws ec2 describe-security-groups --group-ids "$group" --query 'SecurityGroups[0]' |
  jq -e --arg router "$router" --arg vpc "$vpc" '
    .VpcId==$vpc and
    (.IpPermissions | length==1 and all(.IpProtocol=="tcp" and .FromPort==8080 and .ToPort==8080 and
      ([.UserIdGroupPairs[]?.GroupId]==[$router]) and
      ([.IpRanges[]?, .Ipv6Ranges[]?, .PrefixListIds[]?] | length)==0)) and
    (.IpPermissionsEgress | length==1 and all(.IpProtocol=="tcp" and .FromPort==443 and .ToPort==443))
  ' >/dev/null

bucket=$(aws cloudformation describe-stack-resource --stack-name api-demo --logical-resource-id ServerlessDeploymentBucket \
  --query StackResourceDetail.PhysicalResourceId --output text)
[[ $bucket =~ ^[a-z0-9][a-z0-9.-]+$ ]]
cp "$(command -v node)" "$dir/node"
tar -czf "$dir/bundle.tgz" -C deploy/church-store store.cjs lifecycle.cjs s3-backup.cjs automatic.cjs replacement-check.cjs \
  -C "$dir" node receipt.json
release=$(sha256sum "$dir/bundle.tgz" | cut -d' ' -f1)
uploaded=true
aws s3api put-object --bucket "$bucket" --key "$prefix/bundle.tgz" --body "$dir/bundle.tgz" \
  --server-side-encryption AES256 --if-none-match '*' >/dev/null
bundle_url=$(aws s3 presign "s3://$bucket/$prefix/bundle.tgz" --endpoint-url "https://s3.$AWS_REGION.amazonaws.com" --expires-in 900)
snapshot_url=$(aws s3 presign "s3://$STORE_S3_BUCKET/$key" --endpoint-url "https://s3.$AWS_REGION.amazonaws.com" --expires-in 900)
report=$(node --input-type=module - "$bucket" "$prefix/report.json" <<'JS'
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
const s3 = new S3Client({ region: "us-east-2", requestChecksumCalculation: "WHEN_REQUIRED" });
const [Bucket, Key] = process.argv.slice(2);
console.log(await getSignedUrl(s3, new PutObjectCommand({ Bucket, Key, ServerSideEncryption: "AES256" }), { expiresIn: 900 }));
JS
)
for url in "$bundle_url" "$snapshot_url" "$report"; do echo "::add-mask::$url"; done
{
  echo '#!/bin/bash'
  printf 'bundle_url=%q\nsnapshot_url=%q\nrelease=%q\nreport=%q\n' "$bundle_url" "$snapshot_url" "$release" "$report"
  cat deploy/church-store/replacement-instance.sh
} > "$dir/boot"

mapping=$(jq -nc --arg root "$root_device" '[
  {DeviceName:$root,Ebs:{Encrypted:true,VolumeSize:10,VolumeType:"gp3",DeleteOnTermination:true}},
  {DeviceName:"/dev/sdf",Ebs:{Encrypted:true,VolumeSize:1,VolumeType:"gp3",DeleteOnTermination:true}}
]')
launch_attempted=true
helper=$(aws ec2 run-instances --image-id "$image" --instance-type t3.micro --client-token "$request" \
  --subnet-id "$subnet" --security-group-ids "$group" --no-associate-public-ip-address \
  --metadata-options HttpTokens=required,HttpPutResponseHopLimit=1,InstanceMetadataTags=disabled \
  --instance-initiated-shutdown-behavior terminate \
  --block-device-mappings "$mapping" --user-data "file://$dir/boot" \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=api-demo-church-replacement},{Key=Drill,Value=$request}]" \
  --query 'Instances[0].InstanceId' --output text)
[[ $helper =~ ^i-[0-9a-f]+$ && $helper != "$worker" ]]
aws ec2 wait instance-exists --instance-ids "$helper"
actual=$(aws ec2 describe-instances --instance-ids "$helper" --query 'Reservations[0].Instances[0]')
jq -e --arg group "$group" --arg subnet "$subnet" '
  .SubnetId==$subnet and .PublicIpAddress==null and .IamInstanceProfile==null and .KeyName==null and
  ([.SecurityGroups[].GroupId]==[$group]) and .MetadataOptions.HttpTokens=="required" and
  (.BlockDeviceMappings | length==2 and all(.Ebs.DeleteOnTermination))
' <<<"$actual" >/dev/null
mapfile -t volumes < <(jq -er '.BlockDeviceMappings[].Ebs.VolumeId' <<<"$actual")
[[ ${#volumes[@]} == 2 && ${volumes[0]} =~ ^vol-[0-9a-f]+$ && ${volumes[1]} =~ ^vol-[0-9a-f]+$ ]]
aws ec2 describe-volumes --volume-ids "${volumes[@]}" --query 'Volumes' |
  jq -e --arg instance "$helper" 'length==2 and all(.Encrypted and .VolumeType=="gp3" and
    (.Attachments | length==1 and .[0].InstanceId==$instance and .[0].DeleteOnTermination))' >/dev/null

for _ in {1..90}; do
  if aws s3api head-object --bucket "$bucket" --key "$prefix/report.json" >/dev/null 2>&1; then
    aws s3api get-object --bucket "$bucket" --key "$prefix/report.json" "$dir/report.json" >/dev/null
    if jq -e '.ok==false' "$dir/report.json" >/dev/null; then
      jq -er '"Replacement verification failed during instance boot at line " + (.line|tonumber|tostring)' "$dir/report.json"
      exit 1
    fi
    jq -e --arg church "$church" --arg sha "$snapshot_sha" --arg release "$release" '
      .ok==true and .restored==true and .restart==true and .writePersisted==true and
      .church==$church and .sha256==$sha and .release==$release and (.tables>0 and .rows>=3)
    ' "$dir/report.json" >/dev/null
    jq -r '"Verified replacement EC2 restore, permissions, and restart persistence across " +
      (.tables|tostring) + " tables and " + (.rows|tostring) + " fixture rows"' "$dir/report.json"
    exit 0
  fi
  sleep 5
done
echo "Replacement verification returned no report"
exit 1
