#!/usr/bin/env bash
# Only the live demo stack. Neither church data nor rollback disks are cleanup targets.
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
stack=api-demo-church-store
outputs=$(aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].Outputs')
worker=$(jq -er '.[]|select(.OutputKey=="Instance").OutputValue' <<<"$outputs")
volume=$(jq -er '.[]|select(.OutputKey=="DataVolume").OutputValue' <<<"$outputs")
instance=$(aws ec2 describe-instances --instance-ids "$worker" --query 'Reservations[0].Instances[0]')
jq -e --arg stack "$stack" '.State.Name=="running" and .MetadataOptions.HttpTokens=="required" and (.PublicIpAddress==null) and
  all(.NetworkInterfaces[]; .Association.PublicIp==null) and (.Tags|any(.Key=="aws:cloudformation:stack-name" and .Value==$stack))' <<<"$instance" >/dev/null
root=$(jq -er '.BlockDeviceMappings[]|select(.DeviceName=="/dev/xvda")|.Ebs.VolumeId' <<<"$instance")
aws ec2 describe-volumes --volume-ids "$volume" "$root" | jq -e --arg worker "$worker" --arg data "$volume" '
  (.Volumes|length==2) and all(.Volumes[]; .Encrypted and .State=="in-use" and .Attachments[0].InstanceId==$worker and
  (.VolumeId!=$data or (.Attachments[0].Device=="/dev/sdf" and .Attachments[0].DeleteOnTermination==false)))' >/dev/null
aws lambda invoke --function-name "$stack" --cli-binary-format raw-in-base64-out --payload '{"op":"health"}' "$RUNNER_TEMP/postflight.json" >/dev/null
jq -e '.ok and .engine=="sqlite" and .offsite and (.release|length==40)' "$RUNNER_TEMP/postflight.json" >/dev/null
echo "Verified the running demo worker, encrypted boot disk and retained church volume"

if [[ ${CLEAN_INSTALLER:-false} == true ]]; then
  # Run 49157968342 failed its partition preflight, before the boot swap.
  # This first installer predated automatic cleanup of never-booted clones.
  release=85341866efafcd3ee036bb8b4bdd19adf46e7ea9
  [[ $(jq -er .release "$RUNNER_TEMP/postflight.json") != "$release" ]]
  clones=$(aws ec2 describe-volumes --filters "Name=tag:Name,Values=api-demo-worker-root" \
    "Name=tag:Release,Values=$release" "Name=status,Values=available" \
    "Name=availability-zone,Values=$(jq -er .Placement.AvailabilityZone <<<"$instance")" --query Volumes)
  if [[ $(jq length <<<"$clones") == 0 ]]; then echo "No abandoned installer clone"; exit 0; fi
  clone=$(jq -er 'select(length==1) | .[0] | select(.Encrypted and .Size==10 and .VolumeType=="gp3" and
    (.Attachments|length==0) and (.SnapshotId|startswith("snap-")) and
    .CreateTime>="2026-12-13T20:15:22" and .CreateTime<"2026-12-13T20:18:19") | .VolumeId' <<<"$clones")
  [[ $clone =~ ^vol-[a-f0-9]+$ && $clone != "$root" && $clone != "$volume" ]]
  aws ec2 delete-volume --volume-id "$clone"
  aws ec2 wait volume-deleted --volume-ids "$clone"
  echo "Released the unused 10 GiB installer clone from the first preflight"
fi
