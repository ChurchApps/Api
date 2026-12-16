#!/usr/bin/env bash
# Run only in the demo account. No source data, database URLs or instance role.
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ $GITHUB_REPOSITORY == ChurchApps/Api && $GITHUB_RUN_ID =~ ^[0-9]+$ && $GITHUB_RUN_ATTEMPT =~ ^[0-9]+$ ]]
trial="api-demo-directory-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
stack=api-demo-church-store
resource() {
  aws cloudformation describe-stack-resource --stack-name "$stack" --logical-resource-id "$1" --query StackResourceDetail.PhysicalResourceId --output text
}
subnet=$(resource Private)
router=$(resource RouterGroup)
group=$(resource WorkerGroup)
worker=$(resource Worker)
ami=$(aws ec2 describe-instances --instance-ids "$worker" --query 'Reservations[0].Instances[0].ImageId' --output text)
bucket=$(aws cloudformation describe-stack-resource --stack-name api-demo --logical-resource-id ServerlessDeploymentBucket --query StackResourceDetail.PhysicalResourceId --output text)
key="shared-trial/$trial/worker.tgz"
dir=$(mktemp -d)
cleanup(){
  local result=$?
  trap - EXIT
  set +e
  if [[ ${created:-} == true ]]; then
    aws cloudformation delete-stack --stack-name "$trial" || result=1
    aws cloudformation wait stack-delete-complete --stack-name "$trial" || result=1
  fi
  if [[ ${helper:-} =~ ^i-[0-9a-f]+$ && $helper != "$worker" ]]; then
    aws ec2 terminate-instances --instance-ids "$helper" >/dev/null || result=1
    aws ec2 wait instance-terminated --instance-ids "$helper" || result=1
  fi
  aws s3api delete-object --bucket "$bucket" --key "$key" >/dev/null || result=1
  rm -rf -- "$dir"
  echo "Demo trial cleanup finished"
  exit "$result"
}
trap cleanup EXIT
mkdir "$dir/pack"
git archive HEAD -- package.json tsconfig.json src deploy/church-store/{store,control,lifecycle,s3-backup}.cjs tools/shared-trial/{offline,exercise,language,schema}.mjs tools/shared-trial/{directory,tenants}-v1.json | tar -xf - -C "$dir/pack"
cp "$(command -v node)" "$dir/pack/node"
tar --exclude='.env*' --exclude='*.sqlite*' --exclude='*.db' --exclude='*.pem' --exclude='*.key' --exclude='__tests__' -czf "$dir/worker.tgz" node_modules -C "$dir/pack" .
sum=$(sha256sum "$dir/worker.tgz"|cut -d' ' -f1)
aws s3 cp "$dir/worker.tgz" "s3://$bucket/$key" --only-show-errors
url=$(aws s3 presign "s3://$bucket/$key" --endpoint-url "https://s3.$AWS_REGION.amazonaws.com" --expires-in 900)
echo "::add-mask::$url"
{
  echo '#!/bin/bash'
  printf 'url=%q\nsum=%q\n' "$url" "$sum"
  cat <<'BOOT'
set -euo pipefail
umask 077
trap 'shutdown -h now' EXIT
cd "$(mktemp -d /opt/directory-XXXXXX)"
curl -fsS --retry 4 --max-time 180 "$url" -o worker.tgz
echo "$sum  worker.tgz" | sha256sum --check -
tar -xzf worker.tgz
useradd --system --no-create-home --shell /sbin/nologin validation
chmod 755 node
chown -R validation:validation .
timeout 1200 runuser -u validation -- env TMPDIR="$PWD" TRIAL_BIND=demo-private ./node --import tsx tools/shared-trial/offline.mjs worker
BOOT
} > "$dir/boot"
mapping='[{"DeviceName":"/dev/xvda","Ebs":{"Encrypted":true,"VolumeSize":10,"VolumeType":"gp3","DeleteOnTermination":true}}]'
# Stop on termination. Only this freshly created instance can receive trial requests.
helper=$(aws ec2 run-instances --image-id "$ami" --instance-type t3.medium --subnet-id "$subnet" --security-group-ids "$group" \
 --no-associate-public-ip-address --metadata-options HttpTokens=required --instance-initiated-shutdown-behavior terminate \
 --block-device-mappings "$mapping" --user-data "file://$dir/boot" --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$trial}]" \
 --query 'Instances[0].InstanceId' --output text)
[[ $helper =~ ^i-[0-9a-f]+$ && $helper != "$worker" ]]
ip=$(aws ec2 describe-instances --instance-ids "$helper" --query 'Reservations[0].Instances[0].PrivateIpAddress' --output text)
[[ $ip =~ ^10\.94\.0\.[0-9]+$ ]]
aws cloudformation create-stack --stack-name "$trial" --capabilities CAPABILITY_IAM --timeout-in-minutes 10 \
 --template-body file://tools/shared-trial/gateway.yml --parameters "ParameterKey=Subnet,ParameterValue=$subnet" "ParameterKey=RouterGroup,ParameterValue=$router" "ParameterKey=WorkerIp,ParameterValue=$ip" >/dev/null
created=true
if ! aws cloudformation wait stack-create-complete --stack-name "$trial"; then
  aws cloudformation describe-stack-events --stack-name "$trial" --query 'StackEvents[?ResourceStatus==`CREATE_FAILED`].[LogicalResourceId,ResourceStatusReason]' --output table
  exit 1
fi
url=$(aws cloudformation describe-stacks --stack-name "$trial" --query 'Stacks[0].Outputs[?OutputKey==`Endpoint`].OutputValue' --output text)
[[ $url =~ ^https://[a-z0-9]+\.execute-api\.us-east-2\.amazonaws\.com$ ]]
[[ $(curl -s -o /dev/null --max-time 20 -X POST -w '%{http_code}' "$url/lookup") == 403 ]]
echo 'Verified anonymous access denied'
node tools/shared-trial/traffic.mjs "$url"
