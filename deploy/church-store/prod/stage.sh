#!/usr/bin/env bash
# Create-only staging. No API deploy, IAM changes, directory writes or existing-volume operations.
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && ${GITHUB_SHA:-} =~ ^[a-f0-9]{40}$ ]]
[[ ${AUDIT_ONLY:-} == true || ${AUDIT_ONLY:-} == false ]]
[[ $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
stack=api-prod-church-storage
base=deploy/church-store/prod
dir=$(mktemp -d)
token=$(openssl rand -hex 16)
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  set +e
  # Only a new, failed staging host from this invocation is disposable.
  if [[ -f $dir/launched && ! -f $dir/verified ]];then
    local failed
    failed=$(aws ec2 describe-instances --filters "Name=client-token,Values=$token" \
      "Name=tag:StageToken,Values=$token" "Name=subnet-id,Values=$subnet" --query 'Reservations[].Instances[].InstanceId' --output text)
    if [[ $failed =~ ^i-[a-f0-9]+$ ]];then
      aws ec2 terminate-instances --instance-ids "$failed" >/dev/null &&
        aws ec2 wait instance-terminated --instance-ids "$failed" || status=1
    fi
  fi
  rm -rf -- "$dir"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
api_hash(){
  aws lambda get-function-configuration --function-name api-Prod-web \
    --query '{stage:Environment.Variables.STAGE,environment:Environment.Variables.ENVIRONMENT,revision:RevisionId,state:State}' |
    jq -er 'select(.stage=="Prod" and .environment=="Prod" and .state=="Active")|.revision'
}
before=$(api_hash)
trap 'echo "Staging failed at line $LINENO" >&2' ERR
cp tools/shared-trial/tenants-v1.json "$dir/layout.json"
aws cloudformation validate-template --template-body "file://$base/storage.yaml" >/dev/null
describe(){ aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0]'; }
if ! describe >"$dir/stack" 2>"$dir/error"; then
  [[ $AUDIT_ONLY == false ]] || { echo "No staging stack to audit"; exit 1; }
  grep -q 'does not exist' "$dir/error"
  aws cloudformation create-stack --stack-name "$stack" --template-body "file://$base/storage.yaml" \
    --tags Key=Environment,Value=Prod Key=Purpose,Value=ChurchStoreStaging --timeout-in-minutes 12 \
    --enable-termination-protection >/dev/null
  if ! aws cloudformation wait stack-create-complete --stack-name "$stack"; then
    aws cloudformation describe-stack-events --stack-name "$stack" \
      --query 'StackEvents[?ResourceStatus==`CREATE_FAILED`].[LogicalResourceId,ResourceStatusReason]' --output text
    exit 1
  fi
  describe >"$dir/stack"
fi
outputs=$(jq -ec 'select((.StackStatus=="CREATE_COMPLETE" or .StackStatus=="UPDATE_COMPLETE") and .EnableTerminationProtection and
  (.Tags|any(.Key=="Purpose" and .Value=="ChurchStoreStaging"))) | .Outputs | map({key:.OutputKey,value:.OutputValue})|from_entries' "$dir/stack")
bucket=$(jq -er .Bucket <<<"$outputs")
subnet=$(jq -er .Private <<<"$outputs")
group=$(jq -er .WorkerGroup <<<"$outputs")
vpc=$(jq -er .Network <<<"$outputs")
endpoint=$(jq -er .Endpoint <<<"$outputs")
[[ $bucket =~ ^api-prod-church-storage-bucket-[a-z0-9]+$ && $subnet =~ ^subnet-[a-f0-9]+$ && $group =~ ^sg-[a-f0-9]+$ ]]
aws s3api get-public-access-block --bucket "$bucket" |jq -e '.PublicAccessBlockConfiguration|
  .BlockPublicAcls and .BlockPublicPolicy and .IgnorePublicAcls and .RestrictPublicBuckets' >/dev/null
aws s3api get-bucket-policy-status --bucket "$bucket" | jq -e '.PolicyStatus.IsPublic==false' >/dev/null
aws s3api get-bucket-versioning --bucket "$bucket" | jq -e '.Status=="Enabled"' >/dev/null
aws s3api get-bucket-encryption --bucket "$bucket" | jq -e '.ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault.SSEAlgorithm=="AES256"' >/dev/null
aws s3api get-bucket-ownership-controls --bucket "$bucket" |jq -e '.OwnershipControls.Rules[0].ObjectOwnership=="BucketOwnerEnforced"' >/dev/null
aws s3api get-bucket-policy --bucket "$bucket" |jq -e '.Policy|fromjson|.Statement|
  any(.Effect=="Deny" and .Condition.Bool["aws:SecureTransport"]=="false") and
  any(.Effect=="Deny" and .Condition.StringNotEquals["s3:if-none-match"]=="*") and
  any(.Effect=="Deny" and .Condition.StringNotEquals["s3:x-amz-server-side-encryption"]=="AES256") and
  any(.Effect=="Deny" and .Condition.ArnEquals["aws:PrincipalArn"]=="arn:aws:iam::428019619026:role/ChurchAppsRole")' >/dev/null
aws ec2 describe-route-tables --filters "Name=association.subnet-id,Values=$subnet" --query 'RouteTables' |
  jq -e --arg vpc "$vpc" --arg endpoint "$endpoint" '
    length==1 and .[0].VpcId==$vpc and (.[0].Routes | length==2 and
    all(.State=="active" and (.GatewayId=="local" or .GatewayId==$endpoint)) and any(.GatewayId==$endpoint))' >/dev/null
aws ec2 describe-security-groups --group-ids "$group" --query 'SecurityGroups[0]' |
  jq -e --arg vpc "$vpc" '.VpcId==$vpc and .IpPermissions==[] and
    (.IpPermissionsEgress|length==1 and all(.IpProtocol=="tcp" and .FromPort==443 and .ToPort==443))' >/dev/null
echo "Verified separate production bucket, encryption, versioning, API role exclusion and private network"
hosts=$(aws ec2 describe-instances --filters "Name=tag:Name,Values=$stack" "Name=subnet-id,Values=$subnet" \
  'Name=instance-state-name,Values=pending,running,stopping,stopped' --query 'Reservations[].Instances[]')
if [[ $(jq length <<<"$hosts") == 0 ]]; then
  [[ $AUDIT_ONLY == false ]] || { echo "No stopped host to audit"; exit 1; }
  image=$(aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64 --query Parameter.Value --output text)
  [[ $image =~ ^ami-[a-f0-9]+$ ]]
  release=$GITHUB_SHA
  prefix="staging/$token"
  cp "$(command -v node)" "$dir/node"
  tar czf "$dir/app.tgz" -C deploy/church-store store.cjs lifecycle.cjs s3-backup.cjs automatic.cjs control.cjs \
    -C prod fixture.cjs certificates.sh -C "$dir" node layout.json
  sha=$(sha256sum "$dir/app.tgz"|cut -d' ' -f1)
  aws s3api put-object --bucket "$bucket" --key "$prefix/app.tgz" --body "$dir/app.tgz" \
    --server-side-encryption AES256 --if-none-match '*' >/dev/null
  urls=$(node "$base/presign.mjs" "$bucket" "$prefix")
  url=$(jq -er '.["app.tgz"]' <<<"$urls")
  snapshot_url=$(jq -er '.["source.sqlite"]' <<<"$urls")
  receipt_url=$(jq -er '.["receipt.json"]' <<<"$urls")
  result_url=$(jq -er .result <<<"$urls")
  for value in "$url" "$snapshot_url" "$receipt_url" "$result_url";do echo "::add-mask::$value"; done
  {
    echo '#!/bin/bash'
    printf 'url=%q\nsha=%q\nsnapshot_url=%q\nreceipt_url=%q\nresult_url=%q\nrelease=%q\n' \
      "$url" "$sha" "$snapshot_url" "$receipt_url" "$result_url" "$release"
    cat "$base/boot.sh"
  } >"$dir/boot"
  test "$(wc -c <"$dir/boot")" -lt 16384
  touch "$dir/launched"
  id=$(aws ec2 run-instances --image-id "$image" --instance-type t3.micro --client-token "$token" \
    --subnet-id "$subnet" --security-group-ids "$group" --no-associate-public-ip-address \
    --metadata-options HttpTokens=required,HttpPutResponseHopLimit=1,InstanceMetadataTags=disabled \
    --instance-initiated-shutdown-behavior stop --user-data "file://$dir/boot" \
    --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"Encrypted":true,"VolumeSize":10,"VolumeType":"gp3","DeleteOnTermination":true}},{"DeviceName":"/dev/sdf","Ebs":{"Encrypted":true,"VolumeSize":16,"VolumeType":"gp3","DeleteOnTermination":true}}]' \
    --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$stack},{Key=StageToken,Value=$token},{Key=Bundle,Value=$sha},{Key=Release,Value=$release}]" \
    "ResourceType=volume,Tags=[{Key=Name,Value=$stack},{Key=StageToken,Value=$token}]" \
    --query 'Instances[0].InstanceId' --output text)
  [[ $id =~ ^i-[a-f0-9]+$ ]]
  echo "Waiting for the isolated worker to create a synthetic church, upload its backup and reboot"
  aws ec2 wait instance-exists --instance-ids "$id"
  aws ec2 wait instance-running --instance-ids "$id"
  aws ec2 wait instance-stopped --instance-ids "$id"
else
  echo "Auditing the existing stopped production staging host"
  # A rerun audits the staged host. Never replace, boot or modify it.
  jq -e 'length==1 and .[0].State.Name=="stopped"' <<<"$hosts" >/dev/null
  id=$(jq -er '.[0].InstanceId' <<<"$hosts")
  tags=$(jq -c '.[0].Tags|map({key:.Key,value:.Value})|from_entries' <<<"$hosts")
  jq -e --arg stack "$stack" '.Name==$stack and .Staged=="verified"' <<<"$tags" >/dev/null
  token=$(jq -er .StageToken <<<"$tags")
  prefix="staging/$token"
  release=$(jq -er .Release <<<"$tags")
  sha=$(jq -er .Bundle <<<"$tags")
  [[ $token =~ ^[a-f0-9]{32}$ && $release =~ ^[a-f0-9]{40}$ && $sha =~ ^[a-f0-9]{64}$ ]]
fi
host=$(aws ec2 describe-instances --instance-ids "$id" --query 'Reservations[0].Instances[0]')
jq -e --arg group "$group" --arg token "$token" '.ClientToken==$token and .State.Name=="stopped" and
 .PublicIpAddress==null and .IamInstanceProfile==null and .MetadataOptions.HttpTokens=="required" and
 [.SecurityGroups[].GroupId]==[$group] and (.BlockDeviceMappings|length==2)' <<<"$host" >/dev/null
for key in result receipt.json source.sqlite; do
  aws s3api get-object --bucket "$bucket" --key "$prefix/$key" --checksum-mode ENABLED "$dir/$key" |
    jq -e '.ServerSideEncryption=="AES256" and .VersionId!=null' >/dev/null
  if [[ $key == result && $(cat "$dir/result") != "$release" ]];then
    grep -Ex '(bootstrap|restart) failure at line [0-9]+' "$dir/result" || true
    exit 1
  fi
done
node "$base/check.cjs" "$dir" "$release" "$sha"
volumes(){ aws ec2 describe-volumes --filters "Name=attachment.instance-id,Values=$id" --query 'Volumes'; }
volumes | jq -e --arg t "$token" 'length==2 and all(.Encrypted and (.Tags|any(.Key=="StageToken" and .Value==$t)))' >/dev/null
if [[ -f $dir/launched ]];then
  aws ec2 modify-instance-attribute --instance-id "$id" --block-device-mappings '[{"DeviceName":"/dev/sdf","Ebs":{"DeleteOnTermination":false}}]'
  aws ec2 create-tags --resources "$id" --tags Key=Staged,Value=verified
  touch "$dir/verified"
fi
volumes | jq -e 'any(.Size==16 and .Attachments[0].Device=="/dev/sdf" and .Attachments[0].DeleteOnTermination==false)' >/dev/null
[[ $(api_hash) == "$before" ]]
echo "Staged worker stopped, no instance role, encrypted data volume retained, production web revision unchanged"
