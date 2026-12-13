#!/usr/bin/env bash
# Demo has a private worker with no administrative port or instance role.
# Only a stopped worker's encrypted data volume may be moved for offline migration.
set -Eeuo pipefail
trap 'echo "Demo maintenance failed at line $LINENO"' ERR
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
stack=api-demo-church-store
dir=$RUNNER_TEMP/church-upgrade
prefix="church-maintenance/$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
mkdir -p "$dir"
outputs=$(aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].Outputs')
worker=$(jq -er '.[]|select(.OutputKey=="Instance").OutputValue' <<<"$outputs")
volume=$(jq -er '.[]|select(.OutputKey=="DataVolume").OutputValue' <<<"$outputs")
[[ $worker =~ ^i-[0-9a-f]+$ && $volume =~ ^vol-[0-9a-f]+$ ]]
bucket=$(aws cloudformation describe-stack-resource --stack-name api-demo --logical-resource-id ServerlessDeploymentBucket --query StackResourceDetail.PhysicalResourceId --output text)

instance() { aws ec2 describe-instances --instance-ids "$1" --query 'Reservations[0].Instances[0]'; }
data() { aws ec2 describe-volumes --volume-ids "$volume" --query 'Volumes[0]'; }
attached() {
  data | jq -e --arg id "$1" '.Encrypted and .Attachments == [.Attachments[0]] and
    (.Attachments[0]|.InstanceId==$id and .Device=="/dev/sdf" and .DeleteOnTermination==false and .State=="attached")' >/dev/null
}
stop() {
  case $(instance "$1" | jq -er .State.Name) in
    stopped) return 0 ;;
    stopping) ;;
    running) aws ec2 stop-instances --instance-ids "$1" >/dev/null ;;
    *) return 1 ;;
  esac
  aws ec2 wait instance-stopped --instance-ids "$1"
}
detach() {
  attached "$1"
  [[ $(instance "$1" | jq -r .State.Name) == stopped ]]
  aws ec2 detach-volume --volume-id "$volume" --instance-id "$1" >/dev/null
  aws ec2 wait volume-available --volume-ids "$volume"
}
attach() {
  aws ec2 attach-volume --volume-id "$volume" --device /dev/sdf --instance-id "$1" >/dev/null
  for _ in {1..30}; do
    if attached "$1"; then return 0; fi
    sleep 3
  done
  return 1
}
wait_for_marker() {
  for _ in {1..60}; do
    if aws s3api head-object --bucket "$bucket" --key "$prefix/$1" >/dev/null 2>&1; then return 0; fi
    if [[ $(instance "$helper" | jq -r .State.Name) == stopped ]]; then break; fi
    sleep 4
  done
  echo "No $1 marker from the temporary instance"
  return 1
}

verify_worker() {
  aws ec2 wait instance-running --instance-ids "$worker"
  # EC2 re-reports the attachment during startup, even when already attached while stopped.
  for _ in {1..30}; do
    if attached "$worker"; then
      echo "Original worker is running with the retained demo volume"
      return 0
    fi
    sleep 3
  done
  echo "Could not verify demo data volume"
  return 1
}
cleanup_artifacts() {
  for key in app.tgz ready done; do aws s3api delete-object --bucket "$bucket" --key "$prefix/$key" >/dev/null; done
  echo "Removed temporary deployment objects"
}
if [[ ${1:-} == verify ]]; then
  [[ $PREVIOUS =~ ^([0-9]+)-[0-9]+$ ]]
  run=${BASH_REMATCH[1]}
  prefix="church-maintenance/$PREVIOUS"
  verify_worker
  node upgrade-layout.mjs "$dir"
  subnet=$(instance "$worker" | jq -er .SubnetId)
  helpers=$(aws ec2 describe-instances --filters "Name=tag:Maintenance,Values=$prefix" \
    "Name=tag:Name,Values=api-demo-church-upgrade" "Name=subnet-id,Values=$subnet" \
    'Name=instance-state-name,Values=pending,running,stopping,stopped' --query 'Reservations[].Instances[]')
  # A repeat cleanup may only release a stopped, root-disk-only helper for this run.
  jq -e 'length <= 1' <<<"$helpers" >/dev/null
  if [[ $(jq length <<<"$helpers") == 1 ]]; then
    helper=$(jq -er '.[0] | select(.State.Name=="stopped" and (.BlockDeviceMappings|length)==1 and
      .BlockDeviceMappings[0].DeviceName==.RootDeviceName and .BlockDeviceMappings[0].Ebs.DeleteOnTermination==true) | .InstanceId' <<<"$helpers")
    [[ $helper =~ ^i-[0-9a-f]+$ && $helper != "$worker" ]]
    aws ec2 terminate-instances --instance-ids "$helper" >/dev/null
    aws ec2 wait instance-terminated --instance-ids "$helper"
  fi
  echo "No temporary worker remains"
  cleanup_artifacts
  backup=$(aws ec2 describe-snapshots --owner-ids self --filters "Name=volume-id,Values=$volume" \
    "Name=description,Values=Demo church files before membership upgrade $run" \
    'Name=tag:Name,Values=api-demo-before-membership-upgrade' --query 'Snapshots[0].SnapshotId' --output text)
  [[ $backup =~ ^snap-[0-9a-f]+$ ]]
  aws ec2 wait snapshot-completed --snapshot-ids "$backup"
  echo "Verified completed backup for the demo data volume"
  exit 0
fi

if [[ ${1:-} == restore ]]; then
  # Separate always() step, including if setup, snapshot or migration failed.
  if [[ -s $dir/helper ]]; then
    helper=$(cat "$dir/helper")
    [[ $helper =~ ^i-[0-9a-f]+$ && $helper != "$worker" ]]
    instance "$helper" | jq -e --arg tag "$prefix" '.Tags|any(.Key=="Maintenance" and .Value==$tag)' >/dev/null
    if data | jq -e --arg id "$helper" '.Attachments|any(.InstanceId==$id)' >/dev/null; then
      stop "$helper"
      detach "$helper"
    fi
    if [[ -f $dir/restart ]]; then
      if ! attached "$worker"; then
        aws ec2 wait volume-available --volume-ids "$volume"
        attach "$worker"
      fi
      if [[ $(instance "$worker" | jq -r .State.Name) != running ]]; then
        aws ec2 wait instance-stopped --instance-ids "$worker"
        aws ec2 start-instances --instance-ids "$worker" >/dev/null
      fi
    fi
    verify_worker
    aws ec2 terminate-instances --instance-ids "$helper" >/dev/null
  fi
  if [[ -f $dir/staged ]]; then
    cleanup_artifacts
  fi
  if [[ -f $dir/restart ]]; then
    bash provision.sh
    node upgrade-layout.mjs "$dir"
    if [[ -s $dir/snapshot ]]; then
      aws ec2 wait snapshot-completed --snapshot-ids "$(cat "$dir/snapshot")"
      echo "Pre-upgrade backup complete"
    fi
  fi
  exit 0
fi

attached "$worker"
instance "$worker" >"$dir/original"
jq -e --arg stack "$stack" '.State.Name=="running" and (.Tags|any(.Key=="aws:cloudformation:stack-name" and .Value==$stack))' "$dir/original" >/dev/null
node upgrade-layout.mjs "$dir" "$bucket" "$prefix"
[[ -f $dir/layout.json ]] || exit 0
cp "$(command -v node)" "$dir/node"
cp store.cjs lifecycle.cjs s3-backup.cjs upgrade.cjs "$dir/"
tar czf "$dir/app.tgz" -C "$dir" node store.cjs lifecycle.cjs s3-backup.cjs upgrade.cjs layout.json
sha=$(sha256sum "$dir/app.tgz" | cut -d' ' -f1)
touch "$dir/staged"
aws s3 cp "$dir/app.tgz" "s3://$bucket/$prefix/app.tgz" --only-show-errors
url=$(aws s3 presign "s3://$bucket/$prefix/app.tgz" --endpoint-url "https://s3.$AWS_REGION.amazonaws.com" --expires-in 1800)
echo "::add-mask::$url"
{
  echo '#!/bin/bash'
  printf 'serial=%q\nsha=%q\nurl=%q\nready=%q\ndone_url=%q\n' "${volume//-/}" "$sha" "$url" "$(cat "$dir/ready")" "$(cat "$dir/done")"
  cat upgrade-instance.sh
} >"$dir/start"
aws ec2 run-instances --image-id "$(jq -r .ImageId "$dir/original")" --instance-type t3.micro \
  --subnet-id "$(jq -r .SubnetId "$dir/original")" --security-group-ids "$(jq -r '.SecurityGroups[0].GroupId' "$dir/original")" \
  --no-associate-public-ip-address --metadata-options HttpTokens=required --instance-initiated-shutdown-behavior stop \
  --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"Encrypted":true,"DeleteOnTermination":true,"VolumeType":"gp3","VolumeSize":10}}]' \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=api-demo-church-upgrade},{Key=Maintenance,Value=$prefix}]" \
  --user-data "file://$dir/start" --query 'Instances[0].InstanceId' --output text >"$dir/helper"
helper=$(cat "$dir/helper")
wait_for_marker ready
echo "Maintenance worker ready, stopping demo SQLite to take a consistent backup"
touch "$dir/restart"
stop "$worker"
aws ec2 create-snapshot --volume-id "$volume" --description "Demo church files before membership upgrade $GITHUB_RUN_ID" \
  --tag-specifications 'ResourceType=snapshot,Tags=[{Key=Name,Value=api-demo-before-membership-upgrade}]' \
  --query SnapshotId --output text >"$dir/snapshot"
grep -Eq '^snap-[0-9a-f]+$' "$dir/snapshot"
detach "$worker"
attach "$helper"
wait_for_marker done
echo "Demo SQLite files upgraded, integrity checked and cleanly unmounted"
