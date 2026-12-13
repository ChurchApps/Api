#!/usr/bin/env bash
# Read only. Assert deployed controls and avoid emitting any Lambda variables.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main && ${AWS_REGION:-} == us-east-2 ]]
bucket=${STORE_S3_BUCKET:?}
[[ $bucket == api-demo-church-backups-* ]]
CLEAN_INSTALLER=false bash deploy/church-store/postflight.sh
jq -e '.mtls==true' "$RUNNER_TEMP/postflight.json" >/dev/null
aws lambda get-function-configuration --function-name api-demo-church-store --query Environment.Variables.WORKER_TLS --output text |
  node -e 'const { X509Certificate }=require("node:crypto");
    const certs=JSON.parse(require("node:fs").readFileSync(0,"utf8"));
    for (const field of ["server","client"]) {
      const expiry=Date.parse(new X509Certificate(certs[field]).validTo);
      if (!(expiry>Date.now()+30*86400000)) throw Error("Rotate demo TLS certificates via worker rollout");
    }'
aws s3api get-public-access-block --bucket "$bucket" | jq -e '
  .PublicAccessBlockConfiguration | .BlockPublicAcls and .BlockPublicPolicy and .IgnorePublicAcls and .RestrictPublicBuckets' >/dev/null
aws s3api get-bucket-policy-status --bucket "$bucket" | jq -e '.PolicyStatus.IsPublic==false' >/dev/null
aws s3api get-bucket-versioning --bucket "$bucket" | jq -e '.Status=="Enabled"' >/dev/null
aws s3api get-bucket-encryption --bucket "$bucket" | jq -e '.ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault.SSEAlgorithm=="AES256"' >/dev/null
aws s3api get-bucket-ownership-controls --bucket "$bucket" | jq -e '.OwnershipControls.Rules[0].ObjectOwnership=="BucketOwnerEnforced"' >/dev/null
aws s3api get-bucket-policy --bucket "$bucket" | jq -e '
  .Policy | fromjson | .Statement |
  any(.Effect=="Deny" and .Condition.Bool["aws:SecureTransport"]=="false") and
  any(.Effect=="Deny" and .Condition.StringNotEquals["s3:if-none-match"]=="*") and
  any(.Effect=="Deny" and .Condition.StringNotEquals["s3:x-amz-server-side-encryption"]=="AES256")' >/dev/null
echo "Verified private backup bucket, versioning, encryption, conditional writes and mutual TLS"
