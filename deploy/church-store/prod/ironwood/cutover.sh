#!/usr/bin/env bash
# One church only. The secondary credential is held by the runner, never the web application.
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
[[ $ACTION =~ ^(cutover|preflight|verify|rollback)$ && ! -e .env ]]
base=deploy/church-store/prod/ironwood
dir=$(mktemp -d)
id=$(openssl rand -hex 16)
fn=church-ironwood-transfer-$id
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
trap 'echo "Transfer stopped at line $LINENO" >&2' ERR
web(){
  aws lambda get-function-configuration --function-name api-Prod-web \
    --query '{stage:Environment.Variables.STAGE,environment:Environment.Variables.ENVIRONMENT,revision:RevisionId,state:State,role:Role,network:VpcConfig.{SubnetIds:SubnetIds,SecurityGroupIds:SecurityGroupIds}}'
}
web >"$dir/web"
role=arn:aws:iam::428019619026:role/ChurchAppsRole
jq -e --arg role "$role" '.role==$role and .stage=="Prod" and .environment=="Prod" and .state=="Active" and .network.SubnetIds==["subnet-01a6b61d749d10c46"] and .network.SecurityGroupIds==["sg-052314a1eec2f2567"]' "$dir/web" >/dev/null
if [[ $ACTION == verify ]];then
  bucket=api-prod-church-rolling-428019619026-us-east-2
else
  bucket=$(aws cloudformation describe-stacks --stack-name api-prod-church-storage --query "Stacks[0].Outputs[?OutputKey=='Bucket'].OutputValue" --output text)
  [[ $bucket =~ ^api-prod-church-storage-bucket-[a-z0-9]+$ ]]
  worker=api-Prod-ironwood-store
  token=$(aws ec2 describe-instances --filters "Name=tag:Name,Values=$worker" "Name=instance-state-name,Values=running" --query 'Reservations[].Instances[].ClientToken' --output text)
  [[ $token =~ ^[a-f0-9]{32}$ ]]
  aws ssm get-parameter --name "/prod/ironwood/manager-$token" --with-decryption --query Parameter.Value --output text >"$dir/manager"
  if [[ $ACTION != preflight ]] && ! aws ssm get-parameter --name /prod/ironwood/transfer --query Parameter.Value --output text >"$dir/state" 2>"$dir/notfound";then
    grep -q ParameterNotFound "$dir/notfound"
    [[ $ACTION == cutover ]]
    echo '{}' >"$dir/state"
  fi
fi
aws lambda get-function-configuration --function-name api-Prod-web --query 'Environment.Variables' |
  jq -ce --slurpfile layout "$RUNNER_TEMP/mirror.json" '
    . as $vars | {layout:$layout[0],urls:(["membership","content","giving","doing","messaging","attendance"] |
      map({key:.,value:$vars[(ascii_upcase + "_CONNECTION_STRING")]})|from_entries)}
    | select(.layout|length==134) | select(.urls|all(type=="string" and length>0))' >"$dir/input"
aws lambda get-function-configuration --function-name api-Prod-web --query 'Environment.Variables.JWT_SECRET' |
  node -e 'const key=JSON.parse(require("fs").readFileSync(0));if(!key)process.exit(1);process.stdout.write(require("crypto").createHmac("sha256",key).update("api-Prod-ironwood-store/Hchi650pfrH/v1").digest("hex"))' >"$dir/auth"
  # Confirm the actual web package has both guards before publishing any identity.
  aws lambda get-function --function-name api-Prod-web --query '{url:Code.Location,hash:Configuration.CodeSha256,status:Configuration.LastUpdateStatus}' >"$dir/code"
  node --input-type=module - "$dir" <<'JS'
import {readFileSync,writeFileSync} from "node:fs";
import {createHash} from "node:crypto";
const dir=process.argv[2];
try {
  const {url,hash,status}=JSON.parse(readFileSync(dir+"/code"));
  if(status!=="Successful" || !url.startsWith("https://")) throw Error();
  const res=await fetch(url,{redirect:"error"});
  const bytes=Buffer.from(await res.arrayBuffer());
  if(!res.ok || hash!==createHash("sha256").update(bytes).digest("base64"))throw Error();
  writeFileSync(dir+"/web.zip",bytes);
} catch { console.error("Unable to confirm live production package"); process.exitCode=1; }
JS
  unzip -p "$dir/web.zip" dist/shared/infrastructure/demo/ironwood.js >"$dir/pilot"
  grep -q 'Hchi650pfrH' "$dir/pilot"
  unzip -p "$dir/web.zip" dist/shared/infrastructure/demo/ChurchStore.js >"$dir/store"
  grep -q 'api-Prod-ironwood-store:1' "$dir/store"
  echo "Verified deployed web package and Ironwood routing"
zip="$RUNNER_TEMP/cutover.zip"
openssl rand -hex 32 |tr -d '\n' >"$dir/secret"
jq -nc --rawfile key "$dir/secret" --arg expires "$((($(date +%s)+1500)*1000))" '{Variables:{KEY:$key,EXPIRES:$expires}}' >"$dir/env"
hash=$(openssl dgst -sha256 -binary "$zip" |openssl base64 -A)
aws lambda create-function --function-name "$fn" --role "$role" --runtime nodejs24.x \
  --handler index.handler --timeout 440 --memory-size 2048 --zip-file "fileb://$zip" \
  --vpc-config "$(jq -c .network "$dir/web")" --tags "Purpose=IronwoodTransfer,Run=$id" \
  --environment "file://$dir/env" --publish --query '{hash:CodeSha256,version:Version}' >"$dir/created"
jq -e --arg hash "$hash" '.hash==$hash and .version=="1"' "$dir/created" >/dev/null
aws lambda wait function-active-v2 --function-name "$fn"
web |jq -e --slurpfile before "$dir/web" '.==$before[0]' >/dev/null
node "$base/run.mjs" "$dir" "$bucket" "$fn" "$ACTION"
