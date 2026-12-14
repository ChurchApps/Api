#!/usr/bin/env bash
# Read only. Assert deployed controls and avoid emitting any Lambda variables.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
bucket=${STORE_S3_BUCKET:?}
rolling=${STORE_ROLLING_BUCKET:?}
[[ $bucket == api-demo-church-backups-* ]]
[[ $rolling =~ ^api-demo-church-rolling-[0-9]{12}-us-east-2$ ]]
CLEAN_INSTALLER=false bash deploy/church-store/postflight.sh
jq -e '.mtls==true and .rollingBackups==true' "$RUNNER_TEMP/postflight.json" >/dev/null
aws lambda get-function-configuration --function-name api-demo-church-store --query Environment.Variables.WORKER_TLS --output text |
  node -e 'const { X509Certificate }=require("node:crypto");
    const certs=JSON.parse(require("node:fs").readFileSync(0,"utf8"));
    for (const field of ["server","client"]) {
      const expiry=Date.parse(new X509Certificate(certs[field]).validTo);
      if (!(expiry>Date.now()+30*86400000)) throw Error("Rotate demo TLS certificates via worker rollout");
    }'
for private in "$bucket" "$rolling"; do
  aws s3api get-public-access-block --bucket "$private" | jq -e '
    .PublicAccessBlockConfiguration | .BlockPublicAcls and .BlockPublicPolicy and .IgnorePublicAcls and .RestrictPublicBuckets' >/dev/null
  aws s3api get-bucket-policy-status --bucket "$private" | jq -e '.PolicyStatus.IsPublic==false' >/dev/null
  aws s3api get-bucket-encryption --bucket "$private" | jq -e '.ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault.SSEAlgorithm=="AES256"' >/dev/null
  aws s3api get-bucket-ownership-controls --bucket "$private" | jq -e '.OwnershipControls.Rules[0].ObjectOwnership=="BucketOwnerEnforced"' >/dev/null
done
aws s3api get-bucket-versioning --bucket "$bucket" | jq -e '.Status=="Enabled"' >/dev/null
rolling_versioning=$(aws s3api get-bucket-versioning --bucket "$rolling" --query Status --output text)
[[ -z $rolling_versioning || $rolling_versioning == None ]]
aws s3api get-bucket-policy --bucket "$bucket" | jq -e '
  .Policy | fromjson | .Statement |
  any(.Effect=="Deny" and .Condition.Bool["aws:SecureTransport"]=="false") and
  any(.Effect=="Deny" and .Condition.StringNotEquals["s3:if-none-match"]=="*") and
  any(.Effect=="Deny" and .Condition.StringNotEquals["s3:x-amz-server-side-encryption"]=="AES256")' >/dev/null
aws s3api get-bucket-policy --bucket "$rolling" | jq -e '
  .Policy | fromjson | .Statement |
  any(.Sid=="SecureTransportOnly" and .Effect=="Deny" and .Condition.Bool["aws:SecureTransport"]=="false") and
  any(.Sid=="RequireSnapshotEncryption" and .Effect=="Deny" and .Condition.StringNotEquals["s3:x-amz-server-side-encryption"]=="AES256") and
  any(.Sid=="NoSharedApiAccess" and .Effect=="Deny" and (.Condition.ArnEquals["aws:PrincipalArn"] | endswith(":role/ChurchAppsRole"))) and
  all(.Condition.StringNotEquals["s3:if-none-match"]!= "*")' >/dev/null
echo "Verified privacy, encryption and versioning for both demo backup buckets and mutual TLS"
