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
  if [[ ${volume:-} =~ ^vol-[0-9a-f]+$ ]]; then
    aws ec2 wait volume-available --volume-ids "$volume" && aws ec2 delete-volume --volume-id "$volume" || result=1
  fi
  aws s3api delete-object --bucket "$bucket" --key "$key" >/dev/null || result=1
  rm -rf -- "$dir"
  echo "Demo trial cleanup finished"
  exit "$result"
}
trap cleanup EXIT
mkdir "$dir/pack"
git archive HEAD -- package.json tsconfig.json src deploy/church-store/{store,control,lifecycle,s3-backup}.cjs tools/shared-trial/{offline,exercise,language,schema,reader}.mjs tools/shared-trial/{directory,tenants}-v1.json | tar -xf - -C "$dir/pack"
cp "$(command -v node)" "$dir/pack/node"
tar --exclude='.env*' --exclude='*.sqlite*' --exclude='*.db' --exclude='*.pem' --exclude='*.key' --exclude='__tests__' -czf "$dir/worker.tgz" node_modules -C "$dir/pack" .
sum=$(sha256sum "$dir/worker.tgz"|cut -d' ' -f1)
aws s3 cp "$dir/worker.tgz" "s3://$bucket/$key" --only-show-errors
zone=$(aws ec2 describe-subnets --subnet-ids "$subnet" --query 'Subnets[0].AvailabilityZone' --output text)
volume=$(aws ec2 create-volume --availability-zone "$zone" --encrypted --volume-type gp3 --size 2 --tag-specifications "ResourceType=volume,Tags=[{Key=Name,Value=$trial}]" --query VolumeId --output text)
[[ $volume =~ ^vol-[0-9a-f]+$ ]]
aws ec2 wait volume-available --volume-ids "$volume"

launch(){
local mode=$1 url
url=$(aws s3 presign "s3://$bucket/$key" --endpoint-url "https://s3.$AWS_REGION.amazonaws.com" --expires-in 900)
echo "::add-mask::$url"
{
  echo '#!/bin/bash'
  printf 'url=%q\nsum=%q\n' "$url" "$sum"
  printf 'volume=%q\nmode=%q\n' "$volume" "$mode"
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
serial=$(echo "$volume"|tr -d '-')
disk=""
for _ in {1..90}; do
  disk=$(lsblk -dnpo NAME,SERIAL | awk -v id="$serial" '$2 == id {print $1}')
  if [[ -b $disk ]]; then break; fi
  sleep 2
done
[[ -b $disk ]]
if [[ $mode == seed ]]; then
  if blkid "$disk"; then exit 1; fi
  mkfs.xfs "$disk"
fi
mkdir /mnt/directory
mount -o nodev,nosuid,noexec "$disk" /mnt/directory
mountpoint -q /mnt/directory
chown validation:validation /mnt/directory
timeout 1200 runuser -u validation -- env TMPDIR=/mnt/directory TRIAL_BIND=demo-private ./node --import tsx tools/shared-trial/offline.mjs worker "$mode"
BOOT
} > "$dir/boot"
mapping='[{"DeviceName":"/dev/xvda","Ebs":{"Encrypted":true,"VolumeSize":10,"VolumeType":"gp3","DeleteOnTermination":true}}]'
# Stop on termination. Only this freshly created instance can receive trial requests.
helper=$(aws ec2 run-instances --image-id "$ami" --instance-type t3.medium --subnet-id "$subnet" --security-group-ids "$group" \
 --no-associate-public-ip-address --metadata-options HttpTokens=required --instance-initiated-shutdown-behavior terminate \
 --block-device-mappings "$mapping" --user-data "file://$dir/boot" --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$trial}]" \
 --query 'Instances[0].InstanceId' --output text)
[[ $helper =~ ^i-[0-9a-f]+$ && $helper != "$worker" ]]
aws ec2 wait instance-running --instance-ids "$helper"
aws ec2 attach-volume --instance-id "$helper" --volume-id "$volume" --device /dev/sdf >/dev/null
aws ec2 wait volume-in-use --volume-ids "$volume"
ip=$(aws ec2 describe-instances --instance-ids "$helper" --query 'Reservations[0].Instances[0].PrivateIpAddress' --output text)
[[ $ip =~ ^10\.94\.0\.[0-9]+$ ]]
}
launch seed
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
node tools/shared-trial/traffic.mjs "$url" | tee "$dir/measured"
count=$(awk '/^Acknowledged writes /{print $3}' "$dir/measured")
[[ $count =~ ^[1-9][0-9]+$ ]]
# Fence the synthetic primary before granting any replacement access to its data.
start=$SECONDS
old=$helper
previous=$ip
aws ec2 terminate-instances --instance-ids "$old" >/dev/null
aws ec2 wait instance-terminated --instance-ids "$old"
aws ec2 wait volume-available --volume-ids "$volume"
launch recover
[[ $helper != "$old" ]]
if [[ $previous != "$ip" ]]; then
  aws cloudformation update-stack --stack-name "$trial" --capabilities CAPABILITY_IAM --use-previous-template \
    --parameters ParameterKey=Subnet,UsePreviousValue=true ParameterKey=RouterGroup,UsePreviousValue=true "ParameterKey=WorkerIp,ParameterValue=$ip" >/dev/null
  aws cloudformation wait stack-update-complete --stack-name "$trial"
fi
node tools/shared-trial/traffic.mjs "$url" recover "$count"
echo "Verified replacement EC2 login, tenant link and writes in $((SECONDS-start)) seconds"
