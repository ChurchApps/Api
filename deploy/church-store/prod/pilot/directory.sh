#!/usr/bin/env bash
# Temporary VPC publisher accepts only a digest-bound, runner-generated request.
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
dir=$(mktemp -d)
id=$(openssl rand -hex 16)
fn=church-store-publish-$id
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
trap 'echo "Directory check stopped at line $LINENO" >&2' ERR
web(){
  aws lambda get-function-configuration --function-name api-Prod-web \
    --query '{stage:Environment.Variables.STAGE,environment:Environment.Variables.ENVIRONMENT,revision:RevisionId,state:State,role:Role,network:VpcConfig.{SubnetIds:SubnetIds,SecurityGroupIds:SecurityGroupIds}}'
}
web >"$dir/web"
role=arn:aws:iam::428019619026:role/ChurchAppsRole
jq -e --arg role "$role" '.role==$role and .stage=="Prod" and .environment=="Prod" and .state=="Active" and .network.SubnetIds==["subnet-01a6b61d749d10c46"] and .network.SecurityGroupIds==["sg-052314a1eec2f2567"]' "$dir/web" >/dev/null
[[ $ACTION == activate || $ACTION == verify ]]
aws lambda get-function-configuration --function-name api-Prod-web --query 'Environment.Variables.MEMBERSHIP_CONNECTION_STRING' |
  jq -ce --arg nonce "$id" --arg action "$ACTION" --rawfile hash "$1/hash" --rawfile auth "$1/auth" '
    select(type=="string" and length>0)|{nonce:$nonce,url:.,hash:$hash,action:$action,auth:$auth}|tojson' >"$dir/request"
challenge=$(jq -jr . "$dir/request"|sha256sum|cut -d" " -f1)
zip="$RUNNER_TEMP/publish.zip"
hash=$(openssl dgst -sha256 -binary "$zip" |openssl base64 -A)
aws lambda create-function --function-name "$fn" --role "$role" --runtime nodejs24.x \
  --handler index.handler --timeout 50 --memory-size 512 --zip-file "fileb://$zip" \
  --vpc-config "$(jq -c .network "$dir/web")" --tags "Purpose=ChurchStoreCompare,Run=$id" \
  --environment "Variables={CHALLENGE=$challenge,EXPIRES=$((($(date +%s)+300)*1000))}" \
  --publish --query '{hash:CodeSha256,version:Version}' >"$dir/created"
jq -e --arg hash "$hash" '.hash==$hash and .version=="1"' "$dir/created" >/dev/null
aws lambda wait function-active-v2 --function-name "$fn"
aws lambda invoke --function-name "$fn" --qualifier 1 --payload "fileb://$dir/request" "$dir/result" |jq -e '.StatusCode==200 and .FunctionError==null' >/dev/null
web |jq -e --slurpfile before "$dir/web" '.==$before[0]' >/dev/null
jq -r 'if .phase then [.phase,.code]|join(" ") else empty end' "$dir/result" |grep -E '^[A-Za-z0-9_. ]{1,110}$' || true
jq -e '.ok==true' "$dir/result" >/dev/null
echo "Verified the production Lambda network path and one active SQLite assignment, one synthetic login and zero MySQL people or roles for the pilot"
