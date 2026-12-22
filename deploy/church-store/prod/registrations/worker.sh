#!/usr/bin/env bash
set +x
set -Eeuo pipefail
umask 077
export AWS_PAGER=""
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
[[ ${GITHUB_REPOSITORY:-} == ChurchApps/Api && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $(aws sts get-caller-identity --query Account --output text) == 428019619026 ]]
[[ ${ACTION:-} =~ ^(audit|provision)$ && ! -e .env ]]
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
step="checking the production network"
trap 'echo "Registrations worker failed while $step (line $LINENO)" >&2' ERR
base=deploy/church-store/prod/registrations
fn=api-Prod-church-store
stack=api-prod-registrations-access
web_role=arn:aws:iam::428019619026:role/ChurchAppsRole
rolling=arn:aws:s3:::api-prod-church-rolling-428019619026-us-east-2/production
outputs(){
  jq -ce '.Outputs | map({key:.OutputKey,value:.OutputValue}) | from_entries'
}
network=$(aws cloudformation describe-stacks --stack-name api-prod-church-storage --query 'Stacks[0]' | outputs)
bucket=$(jq -er .Bucket <<<"$network")
vpc=$(jq -er .Network <<<"$network")
subnet=$(jq -er .Private <<<"$network")
source=$(jq -er .WorkerGroup <<<"$network")
[[ $bucket =~ ^api-prod-church-storage-bucket-[a-z0-9]+$ && $vpc =~ ^vpc-[a-f0-9]+$ &&
   $subnet =~ ^subnet-[a-f0-9]+$ && $source =~ ^sg-[a-f0-9]+$ ]]
[[ $(aws s3api get-bucket-versioning --bucket "$bucket" --query Status --output text) == Enabled ]]

step="checking the registrations access stack"
if ! aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0]' >"$dir/access" 2>"$dir/check"; then
  [[ $ACTION == provision ]] || { echo "Registrations access stack is unavailable" >&2; exit 1; }
  grep -q 'does not exist' "$dir/check"
  aws cloudformation create-stack --stack-name "$stack" --template-body "file://$base/access.yaml" \
    --parameters "ParameterKey=Network,ParameterValue=$vpc" "ParameterKey=Source,ParameterValue=$source" "ParameterKey=Bucket,ParameterValue=$bucket" \
    --capabilities CAPABILITY_IAM --enable-termination-protection >/dev/null
  aws cloudformation wait stack-create-complete --stack-name "$stack" || {
    aws cloudformation describe-stack-events --stack-name "$stack" --query 'StackEvents[?ResourceStatus==`CREATE_FAILED`].[ResourceType,ResourceStatusReason]' --output text
    exit 1
  }
  aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0]' >"$dir/access"
fi
jq -e '.EnableTerminationProtection and (.StackStatus=="CREATE_COMPLETE" or .StackStatus=="UPDATE_COMPLETE")' "$dir/access" >/dev/null
access=$(outputs <"$dir/access")
profile=$(jq -er .Profile <<<"$access")
group=$(jq -er .Group <<<"$access")
role_arn=$(jq -er .Role <<<"$access")
[[ $group =~ ^sg-[a-f0-9]+$ && $group != "$source" &&
   $profile == arn:aws:iam::428019619026:instance-profile/api-prod-registrations-access-Profile-* &&
   $role_arn == arn:aws:iam::428019619026:role/api-prod-registrations-access-Writer-* ]]

step="checking relay ingress and backup permissions"
aws ec2 describe-security-groups --group-ids "$group" --query 'SecurityGroups[0]' |
  jq -e --arg source "$source" --arg vpc "$vpc" '
    .VpcId==$vpc and (.IpPermissions | length==1 and all(
      .IpProtocol=="tcp" and .FromPort==443 and .ToPort==443 and [.UserIdGroupPairs[].GroupId]==[$source] and
      (.IpRanges|length)==0 and (.Ipv6Ranges|length)==0 and (.PrefixListIds|length)==0))' >/dev/null
role=${role_arn##*/}
aws iam get-instance-profile --instance-profile-name "${profile##*/}" --query InstanceProfile |
  jq -e --arg profile "$profile" --arg role "$role_arn" '.Arn==$profile and [.Roles[].Arn]==[$role]' >/dev/null
aws iam get-role --role-name "$role" --query Role.AssumeRolePolicyDocument.Statement |
  jq -e '.==[{Effect:"Allow",Principal:{Service:"ec2.amazonaws.com"},Action:"sts:AssumeRole"}]' >/dev/null
aws iam list-attached-role-policies --role-name "$role" --query AttachedPolicies | jq -e 'length==0' >/dev/null
aws iam list-role-policies --role-name "$role" --query PolicyNames | jq -e '.==["RegistrationBackups"]' >/dev/null
aws iam get-role-policy --role-name "$role" --policy-name RegistrationBackups --query PolicyDocument.Statement |
  jq -e --arg rolling "$rolling" --arg operational "arn:aws:s3:::$bucket/production/churches" '
    (map(select(.Sid=="ArchiveChurchFiles" or .Sid=="ExcludeDedicatedArchives")) | sort_by(.Sid) | map(.Resource |= sort)) as $cold |
    ($cold==[] or $cold==[
      {Sid:"ArchiveChurchFiles",Effect:"Allow",Action:["s3:GetObject","s3:PutObject"],Resource:(
        ["?","??","???","????????","???????????"] | map($rolling+"/archive/"+.+".sqlite") | sort)},
      {Sid:"ExcludeDedicatedArchives",Effect:"Deny",Action:["s3:GetObject","s3:PutObject"],Resource:(
        ["Hchi650pfrH","2ZSd14aDYE4"] | map($rolling+"/archive/"+.+".sqlite") | sort)}
    ]) and (map(select(.Sid!="ArchiveChurchFiles" and .Sid!="ExcludeDedicatedArchives")) | sort_by(.Sid) | map(.Resource |= sort) | .==[
      {Sid:"ExcludeDedicatedChurches",Effect:"Deny",Action:"s3:PutObject",Resource:(
        ["Hchi650pfrH","2ZSd14aDYE4"] |
        map(. as $id | [$operational+"/"+$id+"/*",$rolling+"/churches/"+$id+".sqlite",$rolling+"/weekly/"+$id+".sqlite",$rolling+"/biweekly/"+$id+".sqlite"]) |
        flatten | sort)},
      {Sid:"ExcludeDedicatedWeeklyReads",Effect:"Deny",Action:"s3:GetObject",Resource:(
        ["Hchi650pfrH","2ZSd14aDYE4"] | map($rolling+"/weekly/"+.+".sqlite") | sort)},
      {Sid:"ReadWeeklyForRotation",Effect:"Allow",Action:"s3:GetObject",Resource:(
        ["?","??","???","????????","???????????"] | map($rolling+"/weekly/"+.+".sqlite") | sort)},
      {Sid:"WriteRegistrationBackups",Effect:"Allow",Action:"s3:PutObject",Resource:(
        [$operational+"/???????????/*/???????????.sqlite",$rolling+"/churches/???????????.sqlite",
         $rolling+"/weekly/???????????.sqlite",$operational+"/????????/*/????????.sqlite",
         $rolling+"/churches/????????.sqlite",$rolling+"/weekly/????????.sqlite",
         $operational+"/??/*/??.sqlite",$rolling+"/churches/??.sqlite",$rolling+"/weekly/??.sqlite",
         $operational+"/?/*/?.sqlite",$rolling+"/churches/?.sqlite",$rolling+"/weekly/?.sqlite",
         $operational+"/???/*/???.sqlite",$rolling+"/churches/???.sqlite",$rolling+"/weekly/???.sqlite"] +
        (["?","??","???","????????","???????????"] | map($rolling+"/biweekly/"+.+".sqlite")) | sort)}
    ])' >/dev/null

step="checking the dedicated private worker"
hosts=$(aws ec2 describe-instances --filters "Name=tag:Name,Values=$fn" 'Name=instance-state-name,Values=pending,running,stopping,stopped' --query 'Reservations[].Instances[]')
if [[ $(jq length <<<"$hosts") == 0 ]]; then
  [[ $ACTION == provision ]] || { echo "Registrations worker is absent" >&2; exit 1; }
  step="starting the registrations worker"
  token=$(openssl rand -hex 16)
  node -e 'const layout=require("./deploy/church-store/lifecycle.cjs").configuredLayout(process.argv[1]);if(layout.length!==134)throw Error("Expected the 134-table production projection")' "$PWD/tools/shared-trial/tenants-v1.json"
  cp tools/shared-trial/tenants-v1.json "$dir/layout.json"
  cp "$(command -v node)" "$dir/node"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 \
    -subj /CN=registrations-relay.prod.internal -addext extendedKeyUsage=clientAuth -keyout "$dir/client.key" -out "$dir/client.pem"
  jq -nc --rawfile key "$dir/client.key" --rawfile client "$dir/client.pem" '{key:$key,client:$client}' >"$dir/tls"
  aws ssm put-parameter --name "/prod/registrations/tls-$token" --type SecureString --value "file://$dir/tls" >/dev/null
  tar czf "$dir/app.tgz" -C deploy/church-store store.cjs lifecycle.cjs s3-backup.cjs automatic.cjs archive.cjs -C "$dir" node layout.json client.pem
  aws s3api put-object --bucket "$bucket" --key "staging/$token/app.tgz" --body "$dir/app.tgz" \
    --server-side-encryption AES256 --if-none-match '*' >/dev/null
  node "$base/../presign.mjs" "$bucket" "staging/$token" >"$dir/urls"
  {
    echo '#!/bin/bash'
    printf 'url=%q\nresult_url=%q\nsha=%q\nrelease=%q\nbucket=%q\n' \
      "$(jq -er '.["app.tgz"]' "$dir/urls")" "$(jq -er .result "$dir/urls")" \
      "$(sha256sum "$dir/app.tgz"|cut -d' ' -f1)" "$GITHUB_SHA" "$bucket"
    cat "$base/boot.sh"
  } >"$dir/boot"
  image=$(aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64 --query Parameter.Value --output text)
  [[ $image =~ ^ami-[a-f0-9]+$ ]]
  id=$(aws ec2 run-instances --image-id "$image" --instance-type t3.medium --client-token "$token" \
    --subnet-id "$subnet" --security-group-ids "$group" --no-associate-public-ip-address \
    --iam-instance-profile "Arn=$profile" --disable-api-termination \
    --metadata-options HttpTokens=required,HttpPutResponseHopLimit=1,InstanceMetadataTags=disabled \
    --instance-initiated-shutdown-behavior stop --user-data "file://$dir/boot" \
    --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"Encrypted":true,"VolumeSize":10,"VolumeType":"gp3","DeleteOnTermination":true}},{"DeviceName":"/dev/sdf","Ebs":{"Encrypted":true,"VolumeSize":64,"VolumeType":"gp3","DeleteOnTermination":false}}]' \
    --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$fn},{Key=Release,Value=$GITHUB_SHA}]" \
      "ResourceType=volume,Tags=[{Key=Name,Value=$fn}]" --query 'Instances[0].InstanceId' --output text)
else
  id=$(jq -er 'select(length==1)|.[0].InstanceId' <<<"$hosts")
fi
[[ $id =~ ^i-[a-f0-9]+$ ]]
if [[ $ACTION == provision ]]; then
  aws ec2 wait instance-running --instance-ids "$id"
fi
step="verifying worker isolation and retained storage"
host=$(aws ec2 describe-instances --instance-ids "$id" --query 'Reservations[0].Instances[0]')
jq -e --arg profile "$profile" --arg subnet "$subnet" --arg group "$group" --arg vpc "$vpc" '
  .State.Name=="running" and .InstanceType=="t3.medium" and .PublicIpAddress==null and .VpcId==$vpc and .SubnetId==$subnet and
  .IamInstanceProfile.Arn==$profile and [.SecurityGroups[].GroupId]==[$group] and
  .MetadataOptions.HttpTokens=="required" and .MetadataOptions.HttpPutResponseHopLimit==1 and
  .MetadataOptions.InstanceMetadataTags=="disabled" and
  any(.BlockDeviceMappings[]; .DeviceName=="/dev/sdf" and .Ebs.DeleteOnTermination==false)' <<<"$host" >/dev/null
[[ $(aws ec2 describe-instance-attribute --instance-id "$id" --attribute disableApiTermination --query DisableApiTermination.Value --output text) == True ]]
disk=$(jq -er '.BlockDeviceMappings[] | select(.DeviceName=="/dev/sdf") | .Ebs.VolumeId' <<<"$host")
[[ $disk =~ ^vol-[a-f0-9]+$ ]]
aws ec2 describe-volumes --volume-ids "$disk" --query 'Volumes[0]' |
  jq -e --arg id "$id" '.Encrypted and .VolumeType=="gp3" and (.Size==64 or .Size==128) and [.Attachments[].InstanceId]==[$id]' >/dev/null
token=$(jq -er .ClientToken <<<"$host")
ip=$(jq -er .PrivateIpAddress <<<"$host")
release=$(jq -er '.Tags[] | select(.Key=="Release") | .Value' <<<"$host")
[[ $token =~ ^[a-f0-9]{32}$ && $ip =~ ^10\.95\.0\.[0-9]+$ && $release =~ ^[a-f0-9]{40}$ ]]
echo "Verified the private registrations worker, scoped backup role and retained encrypted gp3 disk"

step="checking the pinned registrations relay"
node deploy/sqlite/worker-auth.mjs "$dir" "$fn" "$ACTION"
cp "$base/relay.cjs" "$dir/index.js"
chmod 0644 "$dir/index.js"
TZ=UTC touch -t 200001010000 "$dir/index.js"
(cd "$dir" && TZ=UTC zip -Xq relay.zip index.js)
hash=$(openssl dgst -sha256 -binary "$dir/relay.zip" | openssl base64 -A)
if ! aws lambda get-function-configuration --function-name "$fn" --qualifier 1 >"$dir/relay" 2>"$dir/check"; then
  [[ $ACTION == provision ]] || { echo "Published registrations relay is unavailable" >&2; exit 1; }
  grep -q ResourceNotFoundException "$dir/check"
  step="waiting for registrations worker bootstrap"
  aws s3api wait object-exists --bucket "$bucket" --key "staging/$token/result"
  aws s3api get-object --bucket "$bucket" --key "staging/$token/result" "$dir/server.pem" >/dev/null
  if grep -E '^bootstrap failure at line [0-9]+$' "$dir/server.pem"; then
    exit 1
  fi
  openssl x509 -in "$dir/server.pem" -checkend 604800 -noout
  openssl verify -purpose sslserver -verify_hostname registrations.prod.internal -CAfile "$dir/server.pem" "$dir/server.pem" >/dev/null
  step="publishing the registrations relay"
  aws ssm get-parameter --name "/prod/registrations/tls-$token" --with-decryption --query Parameter.Value --output text >"$dir/tls"
  jq -nc --arg ip "$ip" --rawfile auth "$dir/auth" --slurpfile tls "$dir/tls" --rawfile server "$dir/server.pem" \
    '{Variables:{WORKER_IP:$ip,AUTH:$auth,TLS:(($tls[0]+{server:$server})|tojson)}}' >"$dir/environment"
  aws lambda create-function --function-name "$fn" --role "$web_role" \
    --runtime nodejs24.x --handler index.handler --timeout 15 --memory-size 256 --zip-file "fileb://$dir/relay.zip" \
    --vpc-config "SubnetIds=[$subnet],SecurityGroupIds=[$source]" --environment "file://$dir/environment" \
    --publish --tags "Purpose=ChurchRegistrationsStore" --query '{version:Version,hash:CodeSha256}' |
    jq -e --arg hash "$hash" '.version=="1" and .hash==$hash' >/dev/null
fi
if [[ $ACTION == provision ]]; then
  aws lambda wait function-active-v2 --function-name "$fn" --qualifier 1
fi
# Keep existing callers on their pinned relay versions.
if ! aws lambda get-function-configuration --function-name "$fn" --qualifier 4 >"$dir/relay" 2>"$dir/check"; then
  [[ $ACTION == provision ]]
  grep -q ResourceNotFoundException "$dir/check"
  aws lambda get-function-configuration --function-name "$fn" --qualifier 3 >"$dir/v3"
  aws lambda get-function-configuration --function-name "$fn" >"$dir/latest"
  jq -e --slurpfile v3 "$dir/v3" --arg ip "$ip" --arg role "$web_role" '
    .Role==$role and .Environment.Variables.WORKER_IP==$ip and .Environment==$v3[0].Environment and
    .CodeSha256==$v3[0].CodeSha256 and .State=="Active"' "$dir/latest" >/dev/null
  aws lambda update-function-code --function-name "$fn" --zip-file "fileb://$dir/relay.zip" \
    --revision-id "$(jq -er .RevisionId "$dir/latest")" --publish --query 'Version' --output text |grep -qx 4
  aws lambda wait function-active-v2 --function-name "$fn" --qualifier 4
fi
aws lambda get-function-configuration --function-name "$fn" --qualifier 4 >"$dir/relay"
# Legacy API callers remain pinned to the original v4 binary.
jq -e --arg hash "08mEv5Sx2tZZnfsNSU7LbMHiF9HoG9fwWlNRD8HTe04=" --arg ip "$ip" --arg sg "$source" --arg subnet "$subnet" --arg vpc "$vpc" \
  --arg role "$web_role" --rawfile auth "$dir/auth" --rawfile target "$dir/target" '
  .Version=="4" and .State=="Active" and .Runtime=="nodejs24.x" and .Handler=="index.handler" and .CodeSha256==$hash and
  .VpcConfig.SecurityGroupIds==[$sg] and .VpcConfig.SubnetIds==[$subnet] and .VpcConfig.VpcId==$vpc and .Role==$role and
  (.Environment.Variables | keys==["AUTH","TLS","WORKER_IP"] and .WORKER_IP==$ip and (.AUTH==$auth or ($target|startswith("api-Prod-signed-"))))' "$dir/relay" >/dev/null

step="verifying registrations mTLS certificates"
jq -er '.Environment.Variables.TLS | fromjson | .server' "$dir/relay" >"$dir/verified-server.pem"
jq -er '.Environment.Variables.TLS | fromjson | .client' "$dir/relay" >"$dir/verified-client.pem"
jq -er '.Environment.Variables.TLS | fromjson | .key' "$dir/relay" >"$dir/verified-client.key"
for cert in "$dir/verified-server.pem" "$dir/verified-client.pem"; do
  openssl x509 -in "$cert" -checkend 604800 -noout >/dev/null
done
openssl verify -purpose sslserver -verify_hostname registrations.prod.internal \
  -CAfile "$dir/verified-server.pem" "$dir/verified-server.pem" >/dev/null
openssl verify -purpose sslclient -CAfile "$dir/verified-client.pem" "$dir/verified-client.pem" >/dev/null
openssl pkey -in "$dir/verified-client.key" -pubout >"$dir/key.pub"
openssl x509 -in "$dir/verified-client.pem" -pubkey -noout | cmp -s "$dir/key.pub" -

step="checking published relay invocation policy"
if ! aws lambda get-policy --function-name "$fn" --qualifier 4 --query Policy --output text >"$dir/policy" 2>"$dir/check"; then
  [[ $ACTION == provision ]] || { echo "Published registrations relay policy is unavailable" >&2; exit 1; }
  grep -q ResourceNotFoundException "$dir/check"
  aws lambda add-permission --function-name "$fn" --qualifier 4 --statement-id WebRole \
    --principal "$web_role" --action lambda:InvokeFunction >/dev/null
  aws lambda get-policy --function-name "$fn" --qualifier 4 --query Policy --output text >"$dir/policy"
fi
jq -e --arg role "$web_role" --arg fn "arn:aws:lambda:us-east-2:428019619026:function:$fn:4" '
  .Statement==[{Sid:"WebRole",Effect:"Allow",Principal:{AWS:$role},Action:"lambda:InvokeFunction",Resource:$fn}]' "$dir/policy" >/dev/null
step="checking signed registrations relay health"
node "$base/check.mjs" "$dir" "$release"
