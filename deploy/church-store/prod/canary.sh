#!/usr/bin/env bash
# No mutation of the API, staged instance, IAM roles, routes or existing security groups.
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ ${PRIVATE_CANARY:-} == true && ${AUDIT_ONLY:-} == false && ! -e .env ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
dir=$(mktemp -d)
token=$(openssl rand -hex 16)
fn=church-store-canary-$token
base=deploy/church-store/prod
web(){
  aws lambda get-function-configuration --function-name api-Prod-web \
    --query '{stage:Environment.Variables.STAGE,environment:Environment.Variables.ENVIRONMENT,revision:RevisionId,state:State}' |
    jq -er 'select(.stage=="Prod" and .environment=="Prod" and .state=="Active")|.revision'
}
before=$(web)
cleanup(){
  local status=$?
  trap - EXIT INT TERM
  set +e
  if [[ -s $dir/function ]];then
    aws lambda delete-function --function-name "$fn" >/dev/null || status=1
  fi
  if [[ -f $dir/launched ]];then
    target=$(aws ec2 describe-instances --filters "Name=client-token,Values=$token" "Name=tag:Canary,Values=$token" \
      "Name=subnet-id,Values=$subnet" --query 'Reservations[].Instances[].InstanceId' --output text)
    if [[ $target =~ ^i-[a-f0-9]+$ ]];then
      aws ec2 terminate-instances --instance-ids "$target" >/dev/null &&
        aws ec2 wait instance-terminated --instance-ids "$target" || status=1
    else status=1;fi
  fi
  if [[ ${group:-} =~ ^sg-[a-f0-9]+$ ]];then
    aws ec2 delete-security-group --group-id "$group" || status=1
  fi
  rm -rf -- "$dir"
  [[ $(web) == "$before" ]] || status=1
  if [[ $status == 0 ]];then echo "Removed temporary worker, security group and relay. Production web revision unchanged";fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'echo "Canary stopped at line $LINENO" >&2' ERR
# The preceding audit verified the network and the existing stopped worker.
outputs=$(aws cloudformation describe-stacks --stack-name api-prod-church-storage --query 'Stacks[0].Outputs' |
  jq -ce 'map({key:.OutputKey,value:.OutputValue})|from_entries')
bucket=$(jq -er .Bucket <<<"$outputs")
vpc=$(jq -er .Network <<<"$outputs")
subnet=$(jq -er .Private <<<"$outputs")
source=$(jq -er .WorkerGroup <<<"$outputs")
[[ $bucket =~ ^api-prod-church-storage-bucket-[a-z0-9]+$ && $subnet =~ ^subnet-[a-f0-9]+$ && $source =~ ^sg-[a-f0-9]+$ ]]
node "$base/runner.mjs" setup "$dir" "$bucket" "$token"
cp "$RUNNER_TEMP/mirror.json" "$dir/layout.json"
cp "$(command -v node)" "$dir/node"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 \
  -subj /CN=probe.prod.internal -addext extendedKeyUsage=clientAuth -keyout "$dir/client.key" -out "$dir/client.pem"
tar czf "$dir/bundle.tgz" -C deploy/church-store store.cjs lifecycle.cjs s3-backup.cjs control.cjs \
  -C prod uploads.cjs -C "$dir" node layout.json client.pem uploads.json
aws s3api put-object --bucket "$bucket" --key "staging/$token/bundle.tgz" --body "$dir/bundle.tgz" \
  --server-side-encryption AES256 --if-none-match '*' >/dev/null
{
  echo '#!/bin/bash'
  printf 'url=%q\nsha=%q\nrelease=%q\n' "$(cat "$dir/url")" "$(sha256sum "$dir/bundle.tgz"|cut -d' ' -f1)" "$GITHUB_SHA"
  cat "$base/canary-boot.sh"
} >"$dir/boot"
image=$(aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64 --query Parameter.Value --output text)
[[ $image =~ ^ami-[a-f0-9]+$ ]]
group=$(aws ec2 create-security-group --group-name "$fn" --description "Disposable storage canary" --vpc-id "$vpc" --query GroupId --output text)
[[ $group =~ ^sg-[a-f0-9]+$ && $group != "$source" ]]
aws ec2 authorize-security-group-ingress --group-id "$group" --protocol tcp --port 443 --source-group "$source" >/dev/null
aws ec2 revoke-security-group-egress --group-id "$group" --ip-permissions '[{"IpProtocol":"-1","IpRanges":[{"CidrIp":"0.0.0.0/0"}]}]' >/dev/null
aws ec2 authorize-security-group-egress --group-id "$group" --ip-permissions '[{"IpProtocol":"tcp","FromPort":443,"ToPort":443,"IpRanges":[{"CidrIp":"0.0.0.0/0"}]}]' >/dev/null
touch "$dir/launched"
aws ec2 run-instances --image-id "$image" --instance-type t3.micro --client-token "$token" \
  --subnet-id "$subnet" --security-group-ids "$group" --no-associate-public-ip-address \
  --metadata-options HttpTokens=required,HttpPutResponseHopLimit=1,InstanceMetadataTags=disabled \
  --instance-initiated-shutdown-behavior terminate --user-data "file://$dir/boot" \
  --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"Encrypted":true,"VolumeSize":10,"VolumeType":"gp3","DeleteOnTermination":true}}]' \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$fn},{Key=Canary,Value=$token}]" \
  --query 'Instances[0].{id:InstanceId,ip:PrivateIpAddress}' >"$dir/worker"
id=$(jq -er .id "$dir/worker")
ip=$(jq -er .ip "$dir/worker")
[[ $id =~ ^i-[a-f0-9]+$ && $ip =~ ^10\.95\.0\.[0-9]+$ ]]
cp "$base/relay.cjs" "$dir/index.js"
(cd "$dir" && zip -q relay.zip index.js)
hash=$(openssl dgst -sha256 -binary "$dir/relay.zip" |openssl base64 -A)
jq -nc --arg ip "$ip" --arg key "$(cat "$dir/verify")" --arg expires "$((($(date +%s)+900)*1000))" \
  '{Variables:{WORKER_IP:$ip,VERIFY_KEY:$key,EXPIRES:$expires}}' >"$dir/environment"
aws lambda create-function --function-name "$fn" --role arn:aws:iam::428019619026:role/ChurchAppsRole \
  --runtime nodejs24.x --handler index.handler --timeout 12 --memory-size 512 --zip-file "fileb://$dir/relay.zip" \
  --vpc-config "SubnetIds=[$subnet],SecurityGroupIds=[$source]" --environment "file://$dir/environment" \
  --publish --tags "Purpose=ChurchStoreCanary,Run=$token" --query '{hash:CodeSha256,version:Version}' >"$dir/function"
jq -e --arg hash "$hash" '.hash==$hash and .version=="1"' "$dir/function" >/dev/null
aws lambda wait function-active-v2 --function-name "$fn"
aws ec2 wait instance-running --instance-ids "$id"
aws ec2 describe-instances --instance-ids "$id" --query 'Reservations[0].Instances[0]' |
  jq -e --arg token "$token" --arg sg "$group" '.ClientToken==$token and .IamInstanceProfile==null and .PublicIpAddress==null and [.SecurityGroups[].GroupId]==[$sg]' >/dev/null
node "$base/runner.mjs" exercise "$dir" "$bucket" "$token" "$ip" "$id"
