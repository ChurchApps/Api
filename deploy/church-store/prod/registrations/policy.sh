#!/usr/bin/env bash
# Manage the new-registration policy through a temporary VPC Lambda.
set +x
set -Eeuo pipefail
umask 077
export AWS_PAGER=""
account=428019619026
region=us-east-2
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == "$region" ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && $(git rev-parse HEAD) == "$GITHUB_SHA" && ! -e .env ]]
[[ ${ACTION:-} =~ ^(prepare|enable|pause|status|activity)$ ]]
test_church=${TEST_CHURCH:-}
[[ -z $test_church || ($ACTION == status && $test_church =~ ^[A-Za-z0-9_-]{11}$) ]]
[[ $(aws sts get-caller-identity --region "$region" --query Account --output text) == "$account" ]]

dir=$(mktemp -d)
nonce=$(openssl rand -hex 16)
fn=church-registration-policy-$nonce
cleanup() {
  local status=$?
  trap - EXIT INT TERM ERR
  if [[ -f $dir/create-attempted ]] &&
    ! aws lambda delete-function --region "$region" --function-name "$fn" > /dev/null 2>"$dir/delete-error" &&
    ! grep -Fq ResourceNotFoundException "$dir/delete-error"; then
    echo "Unable to remove temporary policy Lambda $fn" >&2
    status=1
  fi
  rm -rf -- "$dir"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'echo "Registration policy stopped at line $LINENO" >&2' ERR

if [[ $ACTION == activity ]]; then
  printf %s "$REPORT_CERTIFICATE" | base64 -d | openssl x509 -out "$dir/recipient.pem"
  openssl x509 -in "$dir/recipient.pem" -checkend 0 -noout
fi

base=deploy/church-store/prod/registrations
node_modules/.bin/esbuild "$base/policy.cjs" --bundle --platform=node --target=node24 --outfile="$dir/index.js"
(
  cd "$dir"
  node -e 'require("./index.js").handler(null).then(r=>require("node:assert/strict").equal(r.phase,"challenge"))'
  zip -q policy.zip index.js
)
role=arn:aws:iam::$account:role/ChurchAppsRole
web_config() {
  aws lambda get-function-configuration --region "$region" --function-name api-Prod-web --output json \
    --query '{stage:Environment.Variables.STAGE,environment:Environment.Variables.ENVIRONMENT,revision:RevisionId,state:State,status:LastUpdateStatus,role:Role,hash:CodeSha256,flag:Environment.Variables.CHURCH_STORE_REGISTRATIONS,network:VpcConfig.{SubnetIds:SubnetIds,SecurityGroupIds:SecurityGroupIds},url:Environment.Variables.MEMBERSHIP_CONNECTION_STRING}'
}
web_config >"$dir/web"
jq -e --arg role "$role" '
  .role==$role and .stage=="Prod" and .environment=="Prod" and .state=="Active"
  and (.url|type=="string" and length>0)
  and .network.SubnetIds==["subnet-01a6b61d749d10c46"] and .network.SecurityGroupIds==["sg-052314a1eec2f2567"]
' "$dir/web" >/dev/null

check_runtime_flags() {
  for name in web socket timer15Min timerMidnight timerScheduledTasks timerWebhooks sesFeedback; do
    aws lambda get-function-configuration --region "$region" --function-name "api-Prod-$name" --output json \
      --query '{stage:Environment.Variables.STAGE,environment:Environment.Variables.ENVIRONMENT,state:State,status:LastUpdateStatus,flag:Environment.Variables.CHURCH_STORE_REGISTRATIONS}' |
      jq -e '.stage=="Prod" and .environment=="Prod" and .state=="Active" and .status=="Successful" and .flag=="1"' >/dev/null ||
      { echo "Registration support is missing from api-Prod-$name" >&2; return 1; }
  done
  aws lambda get-function-configuration --region "$region" --function-name api-Prod-church-store --qualifier 1 --output json \
    --query '{arn:FunctionArn,state:State,version:Version}' |
    jq -e --arg arn "arn:aws:lambda:$region:$account:function:api-Prod-church-store:1" \
      '.arn==$arn and .state=="Active" and .version=="1"' >/dev/null
}

if [[ $ACTION == enable ]]; then
  check_runtime_flags
  aws lambda get-function --region "$region" --function-name api-Prod-web --output json \
    --query '{url:Code.Location,hash:Configuration.CodeSha256,revision:Configuration.RevisionId}' >"$dir/package"
  node --input-type=module - "$dir" <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

const dir = process.argv[2];
try {
  const { url, hash, revision } = JSON.parse(readFileSync(dir + "/package"));
  const web = JSON.parse(readFileSync(dir + "/web"));
  if (hash !== web.hash || revision !== web.revision || new URL(url).protocol !== "https:") throw Error();
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw Error();
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("base64") !== hash) throw Error();
  writeFileSync(dir + "/web.zip", bytes);
} catch {
  console.error("Unable to verify the deployed production web package");
  process.exitCode = 1;
}
JS
  unzip -p "$dir/web.zip" dist/shared/infrastructure/demo/ChurchStore.js >"$dir/church-store"
  grep -Fq 'api-Prod-church-store:1' "$dir/church-store"
  unzip -p "$dir/web.zip" 'dist/shared/infrastructure/demo/*.js' >"$dir/guards"
  grep -Fq 'CHURCH_STORE_REGISTRATIONS' "$dir/guards"
fi

# The only credential sent to the Lambda is the membership URL, in its bound invocation payload.
jq -ce --arg nonce "$nonce" --arg action "$ACTION" --arg testChurch "$test_church" \
  '{nonce:$nonce,action:$action,url:.url,testChurch:$testChurch}|tojson' "$dir/web" >"$dir/request"
challenge=$(jq -jr . "$dir/request" | sha256sum | cut -d " " -f 1)
hash=$(openssl dgst -sha256 -binary "$dir/policy.zip" | openssl base64 -A)
touch "$dir/create-attempted"
aws lambda create-function --region "$region" --function-name "$fn" --role "$role" --runtime nodejs24.x \
  --handler index.handler --timeout 120 --memory-size 512 --zip-file "fileb://$dir/policy.zip" \
  --vpc-config "$(jq -c .network "$dir/web")" --tags "Purpose=ChurchRegistrationPolicy,Run=$nonce" \
  --environment "Variables={CHALLENGE=$challenge,EXPIRES=$((($(date +%s)+420)*1000))}" \
  --publish --output json --query '{hash:CodeSha256,version:Version}' >"$dir/created"
jq -e --arg hash "$hash" '.hash==$hash and .version=="1"' "$dir/created" >/dev/null
aws lambda wait function-active-v2 --region "$region" --function-name "$fn"
web_config | jq -e --slurpfile before "$dir/web" '.==$before[0]' >/dev/null
if [[ $ACTION == enable ]]; then check_runtime_flags; fi
AWS_MAX_ATTEMPTS=1 aws lambda invoke --region "$region" --cli-read-timeout 135 --function-name "$fn" \
  --qualifier 1 --output json --payload "fileb://$dir/request" "$dir/result" |
  jq -e '.StatusCode==200 and .FunctionError==null and .ExecutedVersion=="1"' >/dev/null

if ! jq -e '.ok==true' "$dir/result" >/dev/null; then
  jq -r 'select(.phase|IN("challenge","connect","policy")) | select(.code|test("^(ER_[A-Z_]+|ERR_ASSERTION|CHECK_FAILED)$")) | "Registration policy failed during \(.phase) (\(.code))"' "$dir/result" >&2
  exit 1
fi
if [[ $ACTION == activity ]]; then
  # This repository is public. Only the requesting operator can read the aggregate report.
  sealed=$(jq -ec '.report' "$dir/result" | openssl cms -encrypt -binary -aes-256-cbc -outform DER "$dir/recipient.pem" | base64 -w0)
  echo "Activity report $sealed"
  exit 0
fi
jq -ec '.report | {ready,previousPolicy,policy,assignments}
  + (if has("assignmentsUnchanged") then {assignmentsUnchanged} else {} end)
  + (if has("smoke") then {smoke} else {} end)' "$dir/result"
