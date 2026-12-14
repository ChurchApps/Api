#!/usr/bin/env bash
# Use the production web network for a fixed metadata comparison. No API deployment.
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
dir=$(mktemp -d)
id=$(openssl rand -hex 16)
fn=church-ironwood-check-$id
cleanup(){
  local status=$?
  trap - EXIT INT TERM
  if [[ -s $dir/created ]];then
    aws lambda delete-function --function-name "$fn" || status=1
  fi
  rm -rf -- "$dir"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'echo "Metadata check stopped at line $LINENO" >&2' ERR
web(){
  aws lambda get-function-configuration --function-name api-Prod-web \
    --query '{stage:Environment.Variables.STAGE,environment:Environment.Variables.ENVIRONMENT,revision:RevisionId,state:State,role:Role,network:VpcConfig.{SubnetIds:SubnetIds,SecurityGroupIds:SecurityGroupIds}}'
}
web >"$dir/web"
role=arn:aws:iam::428019619026:role/ChurchAppsRole
jq -e --arg role "$role" '.role==$role and .stage=="Prod" and .environment=="Prod" and .state=="Active" and .network.SubnetIds==["subnet-01a6b61d749d10c46"] and .network.SecurityGroupIds==["sg-052314a1eec2f2567"]' "$dir/web" >/dev/null
# No production credentials in code, function configuration, shell arguments or logs.
aws lambda get-function-configuration --function-name api-Prod-web --query 'Environment.Variables' |
  jq -ce --arg nonce "$id" --arg action "${ACTION:-inspect}" --slurpfile layout "$RUNNER_TEMP/mirror.json" '
    . as $vars | {nonce:$nonce,compareGroups:($action=="groups"),layout:$layout[0],urls:(["membership","content","giving","doing","messaging","attendance"] |
      map({key:.,value:$vars[(ascii_upcase + "_CONNECTION_STRING")]})|from_entries)}
    | select(.layout|length>=134) | select(.urls|all(type=="string" and length>0)) | tojson' >"$dir/request"
challenge=$(jq -jr . "$dir/request"|sha256sum|cut -d" " -f1)
zip="$RUNNER_TEMP/inspect.zip"
if [[ ${1:-} == dry ]];then zip="$RUNNER_TEMP/dry.zip";fi
hash=$(openssl dgst -sha256 -binary "$zip" |openssl base64 -A)
aws lambda create-function --function-name "$fn" --role "$role" --runtime nodejs24.x \
  --handler index.handler --timeout 150 --memory-size 512 --zip-file "fileb://$zip" \
  --vpc-config "$(jq -c .network "$dir/web")" --tags "Purpose=ChurchStoreCompare,Run=$id" \
  --environment "Variables={CHALLENGE=$challenge,EXPIRES=$((($(date +%s)+300)*1000))}" \
  --publish --query '{hash:CodeSha256,version:Version}' >"$dir/created"
jq -e --arg hash "$hash" '.hash==$hash and .version=="1"' "$dir/created" >/dev/null
aws lambda wait function-active-v2 --function-name "$fn"
AWS_MAX_ATTEMPTS=1 aws lambda invoke --cli-read-timeout 175 --function-name "$fn" --qualifier 1 --payload "fileb://$dir/request" "$dir/result" |jq -e '.StatusCode==200 and .FunctionError==null' >/dev/null
web |jq -e --slurpfile before "$dir/web" '.==$before[0]' >/dev/null
jq -c 'if .ok then .report else {phase,code} end' "$dir/result"
if [[ ${1:-} == dry ]];then
  jq -e '.ok and .report.tables==134 and .report.rows>0' "$dir/result" >/dev/null
  echo "Verified a full export and independent row comparison in read-only transactions"
  exit 0
fi
jq -e '.ok and .report.matched and .report.misspelled==0' "$dir/result" >/dev/null
echo 'Verified exact active Ironwood church and counted rows in read-only transactions'
