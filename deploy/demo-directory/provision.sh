#!/bin/bash
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REPOSITORY:-} == ChurchApps/Api && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
dir=$1
[[ $dir == "$RUNNER_TEMP"/* && -s $dir/shared.sqlite ]]
stack=api-demo-directory
resource(){ aws cloudformation describe-stack-resource --stack-name api-demo-church-store --logical-resource-id "$1" --query StackResourceDetail.PhysicalResourceId --output text; }
bucket=api-demo-church-rolling-$(aws sts get-caller-identity --query Account --output text)-us-east-2
key="demo/bootstrap/$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT.tgz"
mkdir "$dir/boot"
git archive HEAD -- package.json src/shared/infrastructure/demo/sqliteSql.ts deploy/demo-directory/{worker,service,gateway,gateway-host}.mjs tools/shared-trial/{language,schema,reader}.mjs tools/shared-trial/{directory,tenants}-v1.json | tar -xf - -C "$dir/boot"
cp "$(command -v node)" "$dir/boot/node"
cp "$dir/shared.sqlite" "$dir/boot"
sed 's/\.prod\.internal/.demo.internal/g' deploy/church-store/prod/certificates.sh >"$dir/certificates.sh"
(cd "$dir" && bash certificates.sh && cp server.pem server.key client.pem boot && tar -czf bundle.tgz -C boot .)
python3 - "$dir" <<'PY'
import pathlib,sys,textwrap
d=pathlib.Path(sys.argv[1])
s=pathlib.Path('deploy/demo-directory/stack.yml').read_text()
for marker,file in [('INSTALL','deploy/demo-directory/install.sh'),('BRIDGE','deploy/church-store/bridge.cjs')]:
 s=s.replace('          #'+marker,textwrap.indent(pathlib.Path(file).read_text(),'          '))
(d/'stack.yml').write_text(s)
PY
original=$(aws ec2 describe-instances --instance-ids "$(resource Worker)" --query 'Reservations[0].Instances[0]')
jq -n --arg subnet "$(resource Private)" --arg worker "$(resource WorkerGroup)" --arg relay "$(resource RouterGroup)" \
 --arg image "$(jq -er .ImageId <<<"$original")" --arg zone "$(jq -er .Placement.AvailabilityZone <<<"$original")" \
 --arg artifact "$key" --arg digest "$(sha256sum "$dir/bundle.tgz"|cut -d' ' -f1)" \
 --rawfile server "$dir/server.pem" --rawfile client "$dir/client.pem" --rawfile key "$dir/client.key" \
 '{Subnet:$subnet,WorkerGroup:$worker,RouterGroup:$relay,Image:$image,Zone:$zone,Artifact:$artifact,Digest:$digest,Credentials:({server:$server,client:$client,key:$key}|tojson)} | to_entries | map({ParameterKey:.key,ParameterValue:.value})' > "$dir/parameters.json"
trap 'aws s3api delete-object --bucket "$bucket" --key "$key" >/dev/null' EXIT
aws s3 cp "$dir/bundle.tgz" "s3://$bucket/$key" --sse AES256 --only-show-errors
aws cloudformation create-stack --stack-name "$stack" --template-body "file://$dir/stack.yml" --parameters "file://$dir/parameters.json" --timeout-in-minutes 12 --capabilities CAPABILITY_IAM --enable-termination-protection >/dev/null
if ! aws cloudformation wait stack-create-complete --stack-name "$stack";then
  aws cloudformation describe-stack-events --stack-name "$stack" --query 'StackEvents[?ResourceStatus==`CREATE_FAILED`].[LogicalResourceId,ResourceStatusReason]' --output table
  exit 1
fi
for _ in {1..36};do
  if aws lambda invoke --function-name "$stack" --cli-binary-format raw-in-base64-out --payload '{"op":"health"}' "$dir/health" >/dev/null && jq -e '.ok and .latest>0 and .weekly>0 and .bytes>0' "$dir/health" >/dev/null;then
    for name in demo/shared.sqlite demo/weekly/shared.sqlite;do
      aws s3api head-object --bucket "$bucket" --key "$name" |jq -e '.ContentLength>0 and .ServerSideEncryption=="AES256"' >/dev/null
    done
    jq -c '{version,bytes,writes,latest,weekly}' "$dir/health"
    exit 0
  fi
  sleep 4
done
echo "Demo directory did not confirm startup and encrypted backups"
exit 1
