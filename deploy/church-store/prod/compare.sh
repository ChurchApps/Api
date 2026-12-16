#!/usr/bin/env bash
# Use the production web network for a fixed metadata comparison. No API deployment.
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
dir=$(mktemp -d)
id=$(openssl rand -hex 16)
fn=church-store-compare-$id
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
if [[ ${1:-} == directory-size ]]; then
  if [[ -n ${CONFIRM_PLAN:-} ]]; then
    [[ -z ${ROUTE_CERT:-} && $CONFIRM_PLAN =~ ^[0-9a-f]{64}$ ]]
  fi
  aws lambda get-function-configuration --function-name api-Prod-web --query 'Environment.Variables.MEMBERSHIP_CONNECTION_STRING' |
    jq -ce --arg nonce "$id" --arg report "${ROUTE_CERT:+yes}" --arg confirm "${CONFIRM_PLAN:-}" 'select(type=="string" and length>0) | {nonce:$nonce,url:.,confirm:$confirm,routes:($report=="yes")} | tojson' >"$dir/request"
else
aws lambda get-function-configuration --function-name api-Prod-web --query 'Environment.Variables' |
  jq -ce --arg nonce "$id" --slurpfile layout "$RUNNER_TEMP/synthetic-layout.json" '
    . as $vars | {nonce:$nonce,layout:$layout[0],urls:(["membership","content","giving","doing","messaging","attendance"] |
      map({key:.,value:$vars[(ascii_upcase + "_CONNECTION_STRING")]})|from_entries)}
    | select(.layout|length>=134) | select(.urls|all(type=="string" and length>0)) | tojson' >"$dir/request"
fi
challenge=$(jq -jr . "$dir/request"|sha256sum|cut -d" " -f1)
zip="$RUNNER_TEMP/compare.zip"
if [[ ${1:-} == directory-size ]]; then zip="$RUNNER_TEMP/directory-size.zip"; fi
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
if [[ ${1:-} == directory-size ]]; then
  if [[ -n ${CONFIRM_PLAN:-} ]]; then
    jq -e '. == {applied:115,preserved:93}' "$dir/result" >/dev/null || { jq -r '.phase // "unexpected response"' "$dir/result"; exit 1; }
    jq -c '{applied,preserved}' "$dir/result"
    exit 0
  fi
  if [[ -n ${ROUTE_CERT:-} ]]; then
    jq -e 'has("phase") == false and (.groups | type=="array")' "$dir/result" >/dev/null
    printf '%s' "$ROUTE_CERT" | base64 -d | openssl x509 -out "$dir/public.pem"
    openssl x509 -in "$dir/public.pem" -checkend 600 -noout
    openssl cms -encrypt -binary -aes-256-gcm -outform DER -in "$dir/result" -out "$RUNNER_TEMP/routes.cms" "$dir/public.pem"
    jq -c '{groups:(.groups|length),unstable:([.groups[]|select(.owner==null)]|length),proposed:([.groups[].members[]|select(.next)]|length),skipped}' "$dir/result"
    exit 0
  fi
  jq -e 'has("phase") == false and (.users.rows>0) and (.churches.rows>0) and all(.. | scalars; type=="number")' "$dir/result" >/dev/null
  jq -cr '"Directory counts " + tojson' "$dir/result"
  exit 0
fi
jq -r 'if .phase then [.phase,.code]|join(" ") else .differences[:150][] end' "$dir/result" |grep -E '^[A-Za-z0-9_. ]{1,110}$' || true
if [[ ${PRIVATE_CANARY:-false} == true ]]; then
  node deploy/church-store/prod/preview.cjs "$dir/result" --new-canary "$RUNNER_TEMP/synthetic-layout.json" "$RUNNER_TEMP/live-layout.json"
  exit 0
fi
node deploy/church-store/prod/preview.cjs "$dir/result"
jq -e '.checked>=134 and .differences==[]' "$dir/result" >/dev/null
echo "Verified production tenant table definitions and indexes in six modules with read-only TLS connections"
