#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
[[ $ACTION =~ ^(audit|provision|activate|verify)$ && ! -e .env ]]
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
trap 'echo "Pilot check stopped at line $LINENO" >&2' ERR
base=deploy/church-store/prod/pilot
fn=api-Prod-church-pilot
stack=api-prod-single-church-access
outputs(){
  aws cloudformation describe-stacks --stack-name "$1" --query 'Stacks[0].Outputs' |
    jq -ce 'map({key:.OutputKey,value:.OutputValue})|from_entries'
}
network=$(outputs api-prod-church-storage)
bucket=$(jq -er .Bucket <<<"$network")
vpc=$(jq -er .Network <<<"$network")
subnet=$(jq -er .Private <<<"$network")
source=$(jq -er .WorkerGroup <<<"$network")
[[ $bucket =~ ^api-prod-church-storage-bucket-[a-z0-9]+$ && $subnet =~ ^subnet-[a-f0-9]+$ && $source =~ ^sg-[a-f0-9]+$ ]]
[[ $(aws s3api get-bucket-versioning --bucket "$bucket" --query Status --output text) == Enabled ]]
if [[ $ACTION == provision ]] && ! aws cloudformation describe-stacks --stack-name "$stack" >/dev/null 2>"$dir/check";then
  grep -q 'does not exist' "$dir/check"
  aws cloudformation create-stack --stack-name "$stack" --template-body "file://$base/access.yaml" \
    --parameters "ParameterKey=Network,ParameterValue=$vpc" "ParameterKey=Source,ParameterValue=$source" "ParameterKey=Bucket,ParameterValue=$bucket" \
    --capabilities CAPABILITY_IAM --enable-termination-protection >/dev/null
  aws cloudformation wait stack-create-complete --stack-name "$stack" || {
    aws cloudformation describe-stack-events --stack-name "$stack" --query 'StackEvents[?ResourceStatus==`CREATE_FAILED`].[ResourceType,ResourceStatusReason]' --output text
    exit 1
  }
fi
access=$(outputs "$stack")
profile=$(jq -er .Profile <<<"$access")
group=$(jq -er .Group <<<"$access")
[[ $group =~ ^sg-[a-f0-9]+$ && $group != "$source" && $profile == arn:aws:iam::428019619026:instance-profile/api-prod-single-church-access-* ]]
hosts=$(aws ec2 describe-instances --filters "Name=tag:Name,Values=$fn" 'Name=instance-state-name,Values=pending,running,stopping,stopped' --query 'Reservations[].Instances[]')
if [[ $(jq length <<<"$hosts") == 0 ]];then
  [[ $ACTION == provision ]]
  token=$(openssl rand -hex 16)
  cp "$RUNNER_TEMP/mirror.json" "$dir/layout.json"
  cp "$(command -v node)" "$dir/node"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 \
    -subj /CN=pilot.prod.internal -addext extendedKeyUsage=clientAuth -keyout "$dir/client.key" -out "$dir/client.pem"
  jq -nc --rawfile key "$dir/client.key" --rawfile client "$dir/client.pem" '{key:$key,client:$client}' >"$dir/tls"
  aws ssm put-parameter --name "/prod/churchPilot/tls-$token" --type SecureString --value "file://$dir/tls" >/dev/null
  tar czf "$dir/app.tgz" -C deploy/church-store store.cjs lifecycle.cjs s3-backup.cjs control.cjs -C "$dir" node layout.json client.pem
  aws s3api put-object --bucket "$bucket" --key "staging/$token/app.tgz" --body "$dir/app.tgz" \
    --server-side-encryption AES256 --if-none-match '*' >/dev/null
  node "$base/../presign.mjs" "$bucket" "staging/$token" >"$dir/urls"
  {
    echo '#!/bin/bash'
    printf 'url=%q\nresult_url=%q\nsha=%q\nrelease=%q\nbucket=%q\n' "$(jq -er '.["app.tgz"]' "$dir/urls")" "$(jq -er .result "$dir/urls")" \
      "$(sha256sum "$dir/app.tgz"|cut -d' ' -f1)" "$GITHUB_SHA" "$bucket"
    cat "$base/boot.sh"
  } >"$dir/boot"
  image=$(aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64 --query Parameter.Value --output text)
  [[ $image =~ ^ami-[a-f0-9]+$ ]]
  id=$(aws ec2 run-instances --image-id "$image" --instance-type t3.micro --client-token "$token" \
    --subnet-id "$subnet" --security-group-ids "$group" --no-associate-public-ip-address \
    --iam-instance-profile "Arn=$profile" --disable-api-termination \
    --metadata-options HttpTokens=required,HttpPutResponseHopLimit=1,InstanceMetadataTags=disabled \
    --instance-initiated-shutdown-behavior stop --user-data "file://$dir/boot" \
    --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"Encrypted":true,"VolumeSize":10,"VolumeType":"gp3","DeleteOnTermination":true}},{"DeviceName":"/dev/sdf","Ebs":{"Encrypted":true,"VolumeSize":16,"VolumeType":"gp3","DeleteOnTermination":false}}]' \
    --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$fn},{Key=Release,Value=$GITHUB_SHA}]" \
      "ResourceType=volume,Tags=[{Key=Name,Value=$fn}]" --query 'Instances[0].InstanceId' --output text)
  aws ec2 wait instance-running --instance-ids "$id"
else
  id=$(jq -er 'select(length==1)|.[0].InstanceId' <<<"$hosts")
fi
[[ $id =~ ^i-[a-f0-9]+$ ]]
host=$(aws ec2 describe-instances --instance-ids "$id" --query 'Reservations[0].Instances[0]')
jq -e --arg profile "$profile" --arg subnet "$subnet" --arg group "$group" '
  .State.Name=="running" and .PublicIpAddress==null and .SubnetId==$subnet and .IamInstanceProfile.Arn==$profile and
  [.SecurityGroups[].GroupId]==[$group] and .MetadataOptions.HttpTokens=="required" and
  any(.BlockDeviceMappings[]; .DeviceName=="/dev/sdf" and .Ebs.DeleteOnTermination==false)' <<<"$host" >/dev/null
token=$(jq -er .ClientToken <<<"$host")
ip=$(jq -er .PrivateIpAddress <<<"$host")
[[ $token =~ ^[a-f0-9]{32}$ && $ip =~ ^10\.95\.0\.[0-9]+$ ]]
echo "Verified private worker, IMDSv2, dedicated instance profile and retained data disk"
aws lambda get-function-configuration --function-name api-Prod-web --query 'Environment.Variables.JWT_SECRET' |
  node -e 'const key=JSON.parse(require("fs").readFileSync(0));if(!key)process.exit(1);process.stdout.write(require("crypto").createHmac("sha256",key).update("api-Prod-church-pilot/2ZSd14aDYE4/v1").digest("hex"))' >"$dir/auth"
cp "$base/relay.cjs" "$dir/index.js"
(cd "$dir" && zip -Xq relay.zip index.js)
if [[ $ACTION == provision ]] && ! aws lambda get-function-configuration --function-name "$fn" >/dev/null 2>"$dir/check";then
  grep -q ResourceNotFoundException "$dir/check"
  aws s3api wait object-exists --bucket "$bucket" --key "staging/$token/result"
  aws s3api get-object --bucket "$bucket" --key "staging/$token/result" "$dir/server.pem" >/dev/null
  grep -E '^bootstrap failure at line [0-9]+$' "$dir/server.pem" && exit 1
  openssl x509 -in "$dir/server.pem" -checkend 604800 -noout
  aws ssm get-parameter --name "/prod/churchPilot/tls-$token" --with-decryption --query Parameter.Value --output text >"$dir/tls"
  jq -nc --arg ip "$ip" --rawfile key "$dir/auth" --slurpfile tls "$dir/tls" --rawfile server "$dir/server.pem" \
    '{Variables:{WORKER_IP:$ip,AUTH:$key,TLS:(($tls[0]+{server:$server})|tojson)}}' >"$dir/environment"
  aws lambda create-function --function-name "$fn" --role arn:aws:iam::428019619026:role/ChurchAppsRole \
    --runtime nodejs24.x --handler index.handler --timeout 12 --memory-size 512 --zip-file "fileb://$dir/relay.zip" \
    --vpc-config "SubnetIds=[$subnet],SecurityGroupIds=[$source]" --environment "file://$dir/environment" \
    --publish --tags "Purpose=SingleChurchPilot" --query Version --output text |grep -x 1
  aws lambda wait function-active-v2 --function-name "$fn"
fi
aws lambda get-function-configuration --function-name "$fn" --qualifier 1 \
  --query '{ip:Environment.Variables.WORKER_IP,network:VpcConfig,role:Role}' |
  jq -e --arg ip "$ip" --arg sg "$source" --arg subnet "$subnet" '.ip==$ip and .network.SecurityGroupIds==[$sg] and .network.SubnetIds==[$subnet] and .role=="arn:aws:iam::428019619026:role/ChurchAppsRole"' >/dev/null
rolling=api-prod-church-rolling-428019619026-us-east-2
node "$base/check.mjs" "$dir" "$rolling" "$ACTION"
if [[ $ACTION == activate || $ACTION == verify ]];then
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
  unzip -p "$dir/web.zip" dist/shared/infrastructure/demo/productionPilot.js >"$dir/pilot"
  grep -q '2ZSd14aDYE4' "$dir/pilot"
  grep -q '_oo5XFrDlRA' "$dir/pilot"
  unzip -p "$dir/web.zip" dist/shared/infrastructure/demo/ChurchStore.js >"$dir/store"
  grep -q 'api-Prod-church-pilot:1' "$dir/store"
  echo "Verified deployed web package and pilot identifiers"
  if [[ $ACTION == activate ]];then
    if ! aws lambda get-policy --function-name "$fn" --qualifier 1 --query Policy --output text >"$dir/policy" 2>"$dir/check";then
      grep -q ResourceNotFoundException "$dir/check"
      aws lambda add-permission --function-name "$fn" --qualifier 1 --statement-id PilotWebRole \
        --principal arn:aws:iam::428019619026:role/ChurchAppsRole --action lambda:InvokeFunction >/dev/null
    fi
    if ! aws ssm get-parameter --name /prod/churchPilot/password --query Parameter.Version >/dev/null 2>"$dir/check";then
      grep -q ParameterNotFound "$dir/check"
      openssl rand -hex 32 |tr -d '\n' >"$dir/new"
      aws ssm put-parameter --name /prod/churchPilot/password --type SecureString --value "file://$dir/new" >/dev/null
    fi
  fi
  aws ssm get-parameter --name /prod/churchPilot/password --with-decryption --query Parameter.Value --output text >"$dir/password"
  node -e 'const fs=require("node:fs");const password=fs.readFileSync(process.argv[1],"utf8").trim();if(!/^[a-f0-9]{64}$/.test(password))process.exit(1);process.stdout.write(require("bcryptjs").hashSync(password,12))' "$dir/password" >"$dir/hash"
  bash "$base/directory.sh" "$dir"
  node "$base/live.mjs" "$dir" "$rolling" "$ACTION"
fi
