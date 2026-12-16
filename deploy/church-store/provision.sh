#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
stack=api-demo-church-store
dir=$(mktemp -d)
trap 'rm -f "$dir"/{params.json,stack.yaml,node,store.cjs,lifecycle.cjs,s3-backup.cjs,automatic.cjs,control.cjs,layout.json,worker.tgz,check.json}; rmdir "$dir"' EXIT
bucket=$(aws cloudformation describe-stack-resource --stack-name api-demo --logical-resource-id ServerlessDeploymentBucket --query StackResourceDetail.PhysicalResourceId --output text)
[[ $(aws lambda get-function-configuration --function-name api-demo-web --query Environment.Variables.STAGE --output text) == demo ]]
if ! aws cloudformation describe-stacks --stack-name "$stack" >/dev/null 2>&1; then
  node --import tsx tools/church-store/demo-layout.ts "$dir/layout.json"
  cd deploy/church-store
  cp "$(command -v node)" "$dir/node"
  cp store.cjs lifecycle.cjs s3-backup.cjs automatic.cjs control.cjs "$dir/"
  tar czf "$dir/worker.tgz" -C "$dir" node store.cjs lifecycle.cjs s3-backup.cjs automatic.cjs control.cjs layout.json
  sha=$(sha256sum "$dir/worker.tgz" | cut -d' ' -f1)
  key="church-store/$sha.tgz"
  aws s3 cp "$dir/worker.tgz" "s3://$bucket/$key" --only-show-errors
  url=$(aws s3 presign "s3://$bucket/$key" --endpoint-url "https://s3.$AWS_REGION.amazonaws.com" --expires-in 1800)
  echo "::add-mask::$url"
  jq -n --arg url "$url" --arg sha "$sha" '[{ParameterKey:"ArchiveUrl",ParameterValue:$url},{ParameterKey:"Sha256",ParameterValue:$sha}]' > "$dir/params.json"
  python3 - "$dir" <<'PY'
import pathlib, sys, textwrap
root=pathlib.Path(sys.argv[1])
template=pathlib.Path('template.yaml').read_text()
marker='          #ROUTER_SOURCE'
assert template.count(marker)==1
(root/'stack.yaml').write_text(template.replace(marker,textwrap.indent(pathlib.Path('bridge.cjs').read_text(),' '*10)))
PY
  aws cloudformation validate-template --template-body "file://$dir/stack.yaml" >/dev/null
  aws cloudformation create-stack --stack-name "$stack" --template-body "file://$dir/stack.yaml" \
    --parameters "file://$dir/params.json" --capabilities CAPABILITY_IAM --timeout-in-minutes 15 \
    --tags Key=Environment,Value=demo Key=Purpose,Value=ChurchStorage >/dev/null
  if ! aws cloudformation wait stack-create-complete --stack-name "$stack"; then
    aws cloudformation describe-stack-events --stack-name "$stack" --query "StackEvents[?ResourceStatus=='CREATE_FAILED'].[LogicalResourceId,ResourceStatusReason]" --output table
    exit 1
  fi
  aws s3api delete-object --bucket "$bucket" --key "$key" >/dev/null
fi
# Existing deployments are only checked. Never replace a populated volume or instance.
aws cloudformation update-termination-protection --enable-termination-protection --stack-name "$stack" >/dev/null
for _ in {1..30}; do
  aws lambda invoke --function-name "$stack" --cli-binary-format raw-in-base64-out --payload '{"op":"health"}' "$dir/check.json" >/dev/null
  if jq -e '.ok and .version==1 and .engine=="sqlite"' "$dir/check.json" >/dev/null; then
    echo "Private demo SQLite store ready"
    exit 0
  fi
  sleep 5
done
echo "Private demo store failed its readiness check"
exit 1
