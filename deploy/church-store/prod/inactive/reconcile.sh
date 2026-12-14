# Clean up only the private resources of the interrupted job, if still present.
previous=api-prod-inactive-49382170708-1
if aws cloudformation describe-stacks --stack-name "$previous" --query 'Stacks[0]' >"$dir/prior-stack" 2>"$dir/check";then
  old=$(jq -er 'select(.CreationTime|startswith("2026-12-14T20:15:"))|.StackId' "$dir/prior-stack")
  [[ $old == "arn:aws:cloudformation:us-east-2:428019619026:stack/$previous/"* ]]
  aws cloudformation delete-stack --stack-name "$old"
  aws cloudformation wait stack-delete-complete --stack-name "$old"
else
  grep -q "does not exist" "$dir/check"
fi
aws lambda list-functions --query 'Functions[?starts_with(FunctionName, `church-inactive-batch-`)].{fn:FunctionName,at:LastModified}' >"$dir/list"
jq -r '.[]|select(.at>="2026-12-14T20:15:" and .at<"2026-12-14T20:21:")|.fn' "$dir/list" >"$dir/prior-functions"
while read -r old; do
  [[ $old =~ ^church-inactive-batch-[a-f0-9]{32}$ ]]
  aws lambda list-tags --resource "arn:aws:lambda:us-east-2:428019619026:function:$old" |
    jq -e --arg run "${old#church-inactive-batch-}" '.Tags.Purpose=="ChurchStoreTransfer" and .Tags.Run==$run' >/dev/null
  aws lambda delete-function --function-name "$old"
done <"$dir/prior-functions"
echo "Verified cleanup of interrupted private access"
