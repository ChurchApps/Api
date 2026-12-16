#!/usr/bin/env bash
# Only the demo workflow can run this. Never reuse the main API stack or its IAM roles.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_RUN_ID:-} =~ ^[0-9]+$ && ${GITHUB_RUN_ATTEMPT:-} =~ ^[0-9]+$ ]]
stack="api-demo-sqlite-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
dir="$RUNNER_TEMP/$stack"
mkdir -m 700 "$dir"
trap 'unlink "$dir/params.json" 2>/dev/null || true' EXIT
bucket=$(aws cloudformation describe-stack-resource --stack-name api-demo --logical-resource-id ServerlessDeploymentBucket --query StackResourceDetail.PhysicalResourceId --output text)
key="sqlite-demo/$stack.tgz"
echo "$bucket" > "$dir/bucket"
cp "$(command -v node)" "$dir/node"
cp .deploy/sqlite-demo/worker.cjs "$dir/"
tar czf "$dir/worker.tgz" -C "$dir" node worker.cjs
aws s3 cp "$dir/worker.tgz" "s3://$bucket/$key" --only-show-errors
# EC2 only downloads this self-contained, checksum-pinned artifact. It has no IAM profile.
url=$(aws s3 presign "s3://$bucket/$key" --endpoint-url "https://s3.$AWS_REGION.amazonaws.com" --expires-in 1800)
echo "::add-mask::$url"
sha=$(sha256sum "$dir/worker.tgz" | cut -d' ' -f1)
jq -n --arg url "$url" --arg sha "$sha" '[{ParameterKey:"ArchiveUrl",ParameterValue:$url},{ParameterKey:"Sha256",ParameterValue:$sha}]' > "$dir/params.json"
python3 - "$dir" <<'PY'
import pathlib, sys, textwrap
root=pathlib.Path(sys.argv[1])
template=pathlib.Path('deploy/sqlite-demo/template.yaml').read_text()
marker='          #ROUTER_SOURCE'
assert template.count(marker)==1
template=template.replace("          #BENCH_SOURCE",textwrap.indent(pathlib.Path("deploy/sqlite-demo/bench.cjs").read_text()," "*10))
(root/'stack.yaml').write_text(template.replace(marker,textwrap.indent(pathlib.Path('deploy/sqlite-demo/router.cjs').read_text(),' '*10)))
PY
aws cloudformation validate-template --template-body "file://$dir/stack.yaml" >/dev/null
aws cloudformation create-stack --stack-name "$stack" --template-body "file://$dir/stack.yaml" \
  --parameters "file://$dir/params.json" --capabilities CAPABILITY_IAM --timeout-in-minutes 12 \
  --tags Key=Environment,Value=demo Key=Purpose,Value=SQLiteSmokeTest \
  --query StackId --output text > "$dir/id"
if ! aws cloudformation wait stack-create-complete --stack-name "$stack"; then
  aws cloudformation describe-stack-events --stack-name "$stack" --query "StackEvents[?ResourceStatus=='CREATE_FAILED'].[LogicalResourceId,ResourceStatusReason]" --output table
  exit 1
fi
output() {
  aws cloudformation describe-stacks --stack-name "$stack" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue|[0]" --output text
}
endpoint=$(output Url)
instance=$(output Instance)
[[ "$endpoint" =~ ^https://[a-z0-9]+\.execute-api\.us-east-2\.amazonaws\.com/attendance/services$ && "$instance" =~ ^i-[0-9a-f]+$ ]]
echo "Testing isolated demo stack $stack"
token=()
if [[ -n ${AWS_SESSION_TOKEN:-} ]]; then token=(-H "x-amz-security-token: $AWS_SESSION_TOKEN"); fi
request() {
  local tenant=$1
  shift
  curl -sS --max-time 12 --aws-sigv4 "aws:amz:us-east-2:execute-api" \
    --user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" "${token[@]}" \
    -H "x-lab-church-id: $tenant" -H 'content-type: application/json' "$@" \
    -D "$dir/headers" -o "$dir/body" -w '%{http_code}' "$endpoint"
}
tenant=LAB00000001
wait_ready() {
  local previous=${1:-}
  for _ in {1..40}; do
    code=$(request "$tenant") || code=000
    if [[ "$code" == 200 ]]; then
      boot=$(awk 'tolower($1)=="x-lab-boot:" {gsub(/\r/,"",$2); print $2}' "$dir/headers")
      if [[ -n "$boot" && "$boot" != "$previous" ]]; then return 0; fi
    fi
    echo "Waiting for EC2 worker (HTTP $code)"
    sleep 6
  done
  jq -r '.message // "No gateway error details"' "$dir/body" || true
  aws ec2 get-console-output --instance-id "$instance" --latest --query Output --output text | grep -E 'ChurchApps demo worker installed|app.tgz: OK|Failed to start churchlab' || true
  return 1
}
wait_ready
test "$(curl -sS -o /dev/null -w '%{http_code}' "$endpoint")" = 403
test "$(request LAB00000002)" = 404
echo "PASS: unsigned caller and unknown church denied"
name="attendance-$GITHUB_RUN_ID"
test "$(request "$tenant" -X PUT --data "{\"name\":\"$name\"}")" = 200
verify() {
  jq -e --arg name "$name" '.engine=="sqlite" and .churchId=="LAB00000001" and any(.services[]; .name==$name)' "$dir/body" >/dev/null
}
test "$(request "$tenant")" = 200
verify
echo "PASS: API Gateway -> Lambda -> EC2 -> SQLite write and read"
aws ec2 reboot-instances --instance-ids "$instance"
wait_ready "$boot"
verify
echo "PASS: changed boot ID and persisted SQLite record on encrypted EBS"
driver=$(output Driver)
for clients in 1 8 20; do
  for workload in login selectChurch people checkin giving lesson; do
    aws lambda invoke --function-name "$driver" --cli-binary-format raw-in-base64-out --cli-read-timeout 135 \
      --payload "$(jq -cn --arg name "$workload" --argjson concurrency "$clients" '{name:$name,concurrency:$concurrency}')" \
      "$dir/result.json" >"$dir/status"
    if ! jq -e '(.FunctionError==null and .StatusCode==200)' "$dir/status" >/dev/null;then
      jq '{errorType}' "$dir/result.json"
      exit 1
    fi
    jq -e 'length==3 and all(.[]; .n>=20 and .p95>0)' "$dir/result.json" >/dev/null
    jq -c '.[]' "$dir/result.json"
  done
done
