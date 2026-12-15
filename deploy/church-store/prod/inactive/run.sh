#!/usr/bin/env bash
# Create a temporary signed migration function and remove all temporary access. No API deployment.
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
dir=$(mktemp -d)
id=$(openssl rand -hex 16)
fn=church-inactive-batch-$id
cleanup(){
  local status=$?
  trap - EXIT INT TERM
  if [[ -s $dir/created ]];then
    aws lambda delete-function --function-name "$fn" || status=1
  fi
  if [[ -s $dir/stack ]];then
    arn=$(cat "$dir/stack")
    if [[ $arn == "arn:aws:cloudformation:us-east-2:428019619026:stack/api-prod-inactive-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT/"* ]];then
      aws cloudformation delete-stack --stack-name "$arn" && aws cloudformation wait stack-delete-complete --stack-name "$arn" || status=1
    else status=1; fi
  fi
  rm -rf -- "$dir"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'echo "Transfer setup stopped at line $LINENO" >&2' ERR
web(){
  aws lambda get-function-configuration --function-name api-Prod-web \
    --query '{stage:Environment.Variables.STAGE,environment:Environment.Variables.ENVIRONMENT,revision:RevisionId,state:State,role:Role,network:VpcConfig.{SubnetIds:SubnetIds,SecurityGroupIds:SecurityGroupIds}}'
}
web >"$dir/web"
role=arn:aws:iam::428019619026:role/ChurchAppsRole
jq -e --arg role "$role" '.role==$role and .stage=="Prod" and .environment=="Prod" and .state=="Active" and .network.SubnetIds==["subnet-01a6b61d749d10c46"] and .network.SecurityGroupIds==["sg-052314a1eec2f2567"]' "$dir/web" >/dev/null
# No production credentials in code, function configuration, shell arguments or logs.
aws lambda get-function-configuration --function-name api-Prod-web --query 'Environment.Variables' |
  jq -ce --arg nonce "$id" --slurpfile layout "$RUNNER_TEMP/mirror.json" '
    . as $vars | {nonce:$nonce,layout:$layout[0],urls:(["membership","content","giving","doing","messaging","attendance"] |
      map({key:.,value:$vars[(ascii_upcase + "_CONNECTION_STRING")]})|from_entries)}
    | select(.layout|length>=134) | select(.urls|all(type=="string" and length>0)) ' >"$dir/input"
[[ $ACTION =~ ^(rehearse|first|pilot|expand|remaining|refresh|month|month-refresh|week|week-refresh|all-check|all|all-refresh)$ && ! -e .env ]]
base=deploy/church-store/prod/inactive
store=api-prod-church-storage
write=no
if [[ $ACTION != rehearse && $ACTION != all-check ]];then
  aws lambda get-function --function-name api-Prod-web --query '{url:Code.Location,hash:Configuration.CodeSha256,status:Configuration.LastUpdateStatus,flag:Configuration.Environment.Variables.CHURCH_STORE_REGISTRATIONS}' >"$dir/code"
  node --input-type=module - "$dir" <<'JS'
import {readFileSync,writeFileSync} from "node:fs";
import {createHash} from "node:crypto";
const dir=process.argv[2];
try {
  const {url,hash,status,flag}=JSON.parse(readFileSync(dir+"/code"));
  if(status!=="Successful"||flag!=="1"||!url.startsWith("https://"))throw Error();
  const response=await fetch(url,{redirect:"error"});
  const bytes=Buffer.from(await response.arrayBuffer());
  if(!response.ok||createHash("sha256").update(bytes).digest("base64")!==hash)throw Error();
  writeFileSync(dir+"/web.zip",bytes);
}catch{process.exitCode=1}
JS
  unzip -p "$dir/web.zip" dist/shared/infrastructure/demo/ChurchStore.js >"$dir/store"
  grep -q "api-Prod-church-store:1" "$dir/store"
  grep -q "api-Prod-church-store:2" "$dir/store"
  grep -q "api-Prod-church-store:4" "$dir/store"
  grep -q "api-Prod-church-store:3" "$dir/store"
  grep -q 'inactive' "$dir/store"
  source "$base/access.sh"
  write=yes
fi
openssl rand -hex 32 | tr -d '\n' >"$dir/secret"
cohort=original
case "$ACTION" in
  month|month-refresh) cohort=month ;;
  week|week-refresh) cohort=week ;;
  all|all-check|all-refresh) cohort=all ;;
esac
jq -nc --arg cohort "$cohort" --rawfile key "$dir/secret" --arg write "$write" --arg expires "$((($(date +%s)+21200)*1000))" '{Variables:{COHORT:$cohort,KEY:$key,WRITE:$write,EXPIRES:$expires}}' >"$dir/env"
zip="$RUNNER_TEMP/inactive.zip"
hash=$(openssl dgst -sha256 -binary "$zip" |openssl base64 -A)
aws lambda create-function --function-name "$fn" --role "$role" --runtime nodejs24.x \
  --handler index.handler --timeout 440 --memory-size 8192 --ephemeral-storage Size=1024 --zip-file "fileb://$zip" \
  --vpc-config "$(jq -c .network "$dir/web")" --tags "Purpose=ChurchStoreTransfer,Run=$id" \
  --environment "file://$dir/env" --publish --query '{hash:CodeSha256,version:Version}' >"$dir/created"
jq -e --arg hash "$hash" '.hash==$hash and .version=="1"' "$dir/created" >/dev/null
aws lambda wait function-active-v2 --function-name "$fn"
web |jq -e --slurpfile before "$dir/web" '.==$before[0]' >/dev/null
node "$base/run.mjs" "$dir" "$fn" "$ACTION"
