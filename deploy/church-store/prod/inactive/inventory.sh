#!/usr/bin/env bash
# Count eligible churches and their tenant rows in read-only transactions. No API deployment.
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
dir=$(mktemp -d)
id=$(openssl rand -hex 16)
fn=church-inactive-inventory-$id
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
  jq -ce --arg nonce "$id" --slurpfile layout "$RUNNER_TEMP/mirror.json" '
    . as $vars | {nonce:$nonce,layout:$layout[0],urls:(["membership","content","giving","doing","messaging","attendance"] |
      map({key:.,value:$vars[(ascii_upcase + "_CONNECTION_STRING")]})|from_entries)}
    | select(.layout|length>=134) | select(.urls|all(type=="string" and length>0)) | tojson' >"$dir/request"
challenge=$(jq -jr . "$dir/request"|sha256sum|cut -d" " -f1)
[[ $ACTION == inventory && ! -e .env ]]
printf %s "$REPORT_CERTIFICATE" | base64 -d | openssl x509 -out "$dir/recipient.pem"
node_modules/.bin/esbuild deploy/church-store/prod/inactive/inventory.mjs --bundle --platform=node --target=node24 \
  --define:import.meta.url=undefined --outfile="$dir/index.js"
(cd "$dir" && zip -q inventory.zip index.js)
zip="$dir/inventory.zip"
hash=$(openssl dgst -sha256 -binary "$zip" |openssl base64 -A)
aws lambda create-function --function-name "$fn" --role "$role" --runtime nodejs24.x \
  --handler index.handler --timeout 440 --memory-size 2048 --zip-file "fileb://$zip" \
  --vpc-config "$(jq -c .network "$dir/web")" --tags "Purpose=ChurchStoreCompare,Run=$id" \
  --environment "Variables={CHALLENGE=$challenge,EXPIRES=$((($(date +%s)+300)*1000))}" \
  --publish --query '{hash:CodeSha256,version:Version}' >"$dir/created"
jq -e --arg hash "$hash" '.hash==$hash and .version=="1"' "$dir/created" >/dev/null
aws lambda wait function-active-v2 --function-name "$fn"
AWS_MAX_ATTEMPTS=1 aws lambda invoke --cli-read-timeout 450 --function-name "$fn" --qualifier 1 --payload "fileb://$dir/request" "$dir/result" |jq -e '.StatusCode==200 and .FunctionError==null' >/dev/null
web |jq -e --slurpfile before "$dir/web" '.==$before[0]' >/dev/null
if ! jq -e '.ok==true' "$dir/result" >/dev/null;then
  jq -r '[.phase,.code]|join(" ")' "$dir/result"|grep -E '^[A-Za-z0-9_. ]{1,110}$' || true
  exit 1
fi
for slot in churches weekly; do
  aws s3api list-objects-v2 --bucket api-prod-church-rolling-428019619026-us-east-2 --prefix "production/$slot/" --query "Contents[].{key:Key,size:Size}" --output json >"$dir/$slot"
done
node --input-type=module - "$dir" <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
const dir=process.argv[2];
const read=name=>JSON.parse(readFileSync(dir+"/"+name));
const {published,assigned,report}=read("result");
for (const slot of ["churches","weekly"]) {
  const keys=new Set(read(slot).filter(obj=>obj.size>0).map(obj=>obj.key));
  report[slot+"AssignedBackups"]=assigned.filter(id=>keys.has("production/"+slot+"/"+id+".sqlite")).length;
  report[slot+"Backups"]=published.filter(id=>keys.has("production/"+slot+"/"+id+".sqlite")).length;
}
writeFileSync(dir+"/report",JSON.stringify(report));
JS
sealed=$(openssl cms -encrypt -in "$dir/report" -binary -aes-256-cbc -outform DER "$dir/recipient.pem" | base64 -w0)
echo "Activity report $sealed"
