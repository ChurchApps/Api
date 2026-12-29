"""Scope GitHub deploy roles to existing CloudFormation stacks. No application data access."""
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ACCOUNT = "428019619026"
REGION = "us-east-2"
PROVIDER = "token.actions.githubusercontent.com"
PROVIDER_ARN = f"arn:aws:iam::{ACCOUNT}:oidc-provider/{PROVIDER}"
TARGETS = {"api": ("Api", ("demo", "Prod")), "ask-api": ("AskApi", ("Demo", "Staging", "Prod")),
           "lessons-api": ("LessonsApi", ("Prod",))}
# Sites that release by copying files to a bucket and refreshing its CDN. Keyed by role name.
WEB = {
    "b1admin-demo": {"repo": "B1Admin", "tier": "demo", "bucket": "demo-chums-app", "distribution": "E2A9G7SSZ01FRB"},
    "b1admin-Prod": {"repo": "B1Admin", "tier": "Prod", "bucket": "chums-app", "distribution": "E2OZ4STEUZXHZZ"},
    "worshipcommons-Prod": {"repo": "WorshipCommons", "tier": "Prod", "bucket": "worshipcommons-app",
                            "distribution": "E363E9V6GH4TVJ", "prune": True, "function": "worshipcommons-apex-redirect"},
}
CFN = f"arn:aws:cloudformation:{REGION}:{ACCOUNT}:stack/"
LAMBDA = f"arn:aws:lambda:{REGION}:{ACCOUNT}:"
IAM = f"arn:aws:iam::{ACCOUNT}:role/"


def aws(*args):
    raw = subprocess.check_output(["aws", *args, "--region", REGION, "--output", "json"])
    return json.loads(raw) if raw.strip() and args[:2] != ("cloudformation", "deploy") else {}


def policy(app, stage, resources):
    stack = f"{app}-{stage}"
    bucket = resources["ServerlessDeploymentBucket"]["PhysicalResourceId"]
    assert re.fullmatch(r"[a-z0-9.-]+", bucket)
    functions = [r["PhysicalResourceId"] for r in resources.values() if r["ResourceType"] == "AWS::Lambda::Function"]
    assert len(functions) == {"api": 9, "ask-api": 1, "lessons-api": 5}[app]
    assert all(name.startswith(stack + "-") and re.fullmatch("[a-zA-Z0-9_-]+", name) for name in functions)
    role = stack + ("-runtime" if app == "ask-api" else "-sqlite-runtime")
    statements = []

    def allow(actions, targets, **spec):
        statements.append(dict(Effect="Allow", Action=actions.split(), Resource=targets, **spec))

    allow("cloudformation:DescribeStacks cloudformation:DescribeStackResource cloudformation:DescribeStackEvents "
          "cloudformation:GetTemplate cloudformation:CreateChangeSet cloudformation:DescribeChangeSet "
          "cloudformation:DeleteChangeSet cloudformation:ExecuteChangeSet", CFN + stack + "/*")
    if app == "api":
        allow("cloudformation:DescribeStacks", CFN + stack + "-runtime-access/*")
        keys = json.loads(Path("deploy/template.json").read_text())["Metadata"]["SsmParameters"]
        paths = [p["Path"].replace("{EnvLower}", stage.lower()) for p in keys.values()]
        assert all(re.fullmatch("/" + stage.lower() + "/[a-zA-Z0-9_-]+", p) and "connectionstring" not in p.lower() for p in paths)
        allow("ssm:GetParameter", [f"arn:aws:ssm:{REGION}:{ACCOUNT}:parameter{p}" for p in paths])
        if stage == "Prod":
            allow("ssm:GetParameter", [f"arn:aws:ssm:{REGION}:{ACCOUNT}:parameter/prod/sqliteSigning/{slot}" for slot in "ab"])
            allow("lambda:GetFunctionConfiguration lambda:InvokeFunction",
                  [LAMBDA + f"function:api-Prod-signed-{slot}-{name}" for slot in "ab"
                   for name in ("directory", "church-store", "church-pilot", "ironwood-store")])
    if app == "lessons-api":
        allow("ssm:GetParameter", f"arn:aws:ssm:{REGION}:{ACCOUNT}:parameter/prod/lessonsApi/runtimeProbe")
    allow("iam:PassRole", IAM + role, Condition={"StringEquals": {"iam:PassedToService": "lambda.amazonaws.com"}})
    allow("iam:GetRole iam:GetRolePolicy iam:ListRolePolicies iam:ListAttachedRolePolicies", IAM + role)
    arn = f"arn:aws:s3:::{bucket}"
    prefix = f"cfn/{app}/{stage}/"
    allow("s3:GetBucketLocation", arn)
    allow("s3:ListBucket", arn, Condition={"StringLike": {"s3:prefix": prefix + "*"}})
    allow("s3:GetObject s3:GetObjectVersion s3:PutObject", arn + "/" + prefix + "*")
    allow("s3:DeleteObject", arn + "/" + prefix + "*")
    allow("lambda:GetFunction lambda:GetFunctionConfiguration lambda:GetFunctionConcurrency lambda:ListTags "
          "lambda:ListVersionsByFunction lambda:GetPolicy lambda:UpdateFunctionCode lambda:UpdateFunctionConfiguration "
          "lambda:PublishVersion", [LAMBDA + "function:" + fn + q for fn in functions for q in ["", ":*"]])
    if app != "api":
        allow("lambda:InvokeFunction", LAMBDA + "function:" + stack + ("-api" if app == "ask-api" else "-migrate"))
    if app != "lessons-api":
        layer = LAMBDA + f"layer:{app}-dependencies-{stage}"
        allow("lambda:PublishLayerVersion lambda:GetLayerVersion lambda:DeleteLayerVersion", [layer, layer + ":*"])
    if app == "api":
        allow("lambda:GetLayerVersion", f"arn:aws:lambda:{REGION}:943013980633:layer:SentryNodeServerlessSDKv10:*")
    rules = [r["PhysicalResourceId"] for r in resources.values() if r["ResourceType"] == "AWS::Events::Rule"]
    if rules:
        assert all(re.fullmatch("[a-zA-Z0-9_.-]+", name) for name in rules)
        allow("events:DescribeRule events:ListTargetsByRule events:ListTagsForResource",
              [f"arn:aws:events:{REGION}:{ACCOUNT}:rule/{name}" for name in rules])
    for r in resources.values():
        prefix = {"AWS::ApiGateway::RestApi": "restapis", "AWS::ApiGatewayV2::Api": "apis"}.get(r["ResourceType"])
        if prefix:
            api = r["PhysicalResourceId"]
            assert re.fullmatch("[0-9a-z]+", api)
            arn = f"arn:aws:apigateway:{REGION}::/{prefix}/{api}"
            allow("apigateway:GET", [arn, arn + "/*"])
            allow("apigateway:POST apigateway:DELETE apigateway:PATCH", [arn + "/deployments", arn + "/deployments/*", arn + "/stages/" + stage])
    return {"Version": "2012-10-17", "Statement": statements}


def resource(app, stage, resources):
    repo, stages = TARGETS[app]
    assert stage in stages
    subject = f"repo:ChurchApps/{repo}:ref:refs/heads/main"
    subjects = [subject]
    if app != "api" and stage == "Prod":
        subjects.append(f"repo:ChurchApps/{repo}:ref:refs/tags/*")
    trust = {"Effect": "Allow", "Principal": {"Federated": PROVIDER_ARN}, "Action": "sts:AssumeRoleWithWebIdentity",
             "Condition": {"StringEquals": {PROVIDER + ":aud": "sts.amazonaws.com"},
                           "StringLike": {PROVIDER + ":sub": subjects}}}
    doc = policy(app, stage, resources)
    assert len(json.dumps(doc, separators=(",", ":"))) < 10240
    return {"Type": "AWS::IAM::Role", "Properties": {
        "RoleName": "github-" + app + "-" + stage + "-release",
        "AssumeRolePolicyDocument": {"Version": "2012-10-17", "Statement": [trust]},
        "Policies": [{"PolicyName": "Release", "PolicyDocument": doc}]}}


def web_role(name, repo_id, owner_id):
    site = WEB[name]
    # GitHub puts the owner and repository ids in the subject for repositories created after July 15, 2026.
    names = [f"ChurchApps/{site['repo']}", f"ChurchApps@{int(owner_id)}/{site['repo']}@{int(repo_id)}"]
    refs = ["refs/heads/main"] + (["refs/tags/*"] if site["tier"] == "Prod" else [])
    trust = {"Effect": "Allow", "Principal": {"Federated": PROVIDER_ARN}, "Action": "sts:AssumeRoleWithWebIdentity",
             "Condition": {"StringEquals": {PROVIDER + ":aud": "sts.amazonaws.com"},
                           "StringLike": {PROVIDER + ":sub": [f"repo:{n}:ref:{r}" for n in names for r in refs]}}}
    bucket = "arn:aws:s3:::" + site["bucket"]
    cdn = f"arn:aws:cloudfront::{ACCOUNT}:"
    invalidate = ["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"]
    configure = ["cloudfront:GetDistributionConfig", "cloudfront:UpdateDistribution"] if "function" in site else []
    statements = [
        {"Effect": "Allow", "Action": ["s3:ListBucket"], "Resource": bucket},
        {"Effect": "Allow", "Action": ["s3:PutObject"] + (["s3:DeleteObject"] if site.get("prune") else []), "Resource": bucket + "/*"},
        {"Effect": "Allow", "Action": invalidate + configure, "Resource": cdn + "distribution/" + site["distribution"]}]
    if "function" in site:
        statements.append({"Effect": "Allow", "Action": ["cloudfront:" + a + "Function" for a in
                           ("Describe", "Get", "Update", "Test", "Publish")], "Resource": cdn + "function/" + site["function"]})
    return {"Type": "AWS::IAM::Role", "Properties": {
        "RoleName": "github-" + name + "-release",
        "AssumeRolePolicyDocument": {"Version": "2012-10-17", "Statement": [trust]},
        "Policies": [{"PolicyName": "Release", "PolicyDocument": {"Version": "2012-10-17", "Statement": statements}}]}}


def maintenance_role(stage):
    """What the storage maintenance workflows need in place of stored keys, limited to one stage where AWS allows it."""
    names = {"demo": ["api-demo", "api-demo-*"], "Prod": ["api-Prod", "api-Prod-*", "api-prod-*"]}[stage]
    subjects = ["repo:ChurchApps/Api:ref:refs/heads/main"] + (["repo:ChurchApps/Api:environment:demo"] if stage == "demo" else [])
    trust = {"Effect": "Allow", "Principal": {"Federated": PROVIDER_ARN}, "Action": "sts:AssumeRoleWithWebIdentity",
             "Condition": {"StringEquals": {PROVIDER + ":aud": "sts.amazonaws.com", PROVIDER + ":sub": subjects}}}
    here = {"StringEquals": {"aws:RequestedRegion": REGION}}

    def each(*prefixes):
        return [prefix + name for prefix in prefixes for name in names]

    roles = each(IAM)
    profiles = each(f"arn:aws:iam::{ACCOUNT}:instance-profile/")
    statements = [
        {"Effect": "Allow", "Action": ["ec2:*", "ec2-instance-connect:*"], "Resource": "*", "Condition": here},
        {"Effect": "Allow", "Action": ["cloudformation:ValidateTemplate", "cloudwatch:GetMetricStatistics",
                                       "logs:DescribeLogGroups", "lambda:ListFunctions", "rds:Describe*", "pi:DescribeDimensionKeys"],
         "Resource": "*", "Condition": here},
        {"Effect": "Allow", "Action": "cloudformation:*", "Resource": [CFN + name + "/*" for name in names]},
        {"Effect": "Allow", "Action": "lambda:*", "Resource": each(LAMBDA + "function:")},
        {"Effect": "Allow", "Action": "logs:*", "Resource": each(f"arn:aws:logs:{REGION}:{ACCOUNT}:log-group:/aws/lambda/")},
        {"Effect": "Allow", "Action": "s3:*", "Resource": [f"arn:aws:s3:::api-{stage.lower()}-*"]},
        {"Effect": "Allow", "Action": ["ssm:GetParameter", "ssm:PutParameter"],
         "Resource": f"arn:aws:ssm:{REGION}:{ACCOUNT}:parameter/{stage.lower()}/*"},
        # Public Amazon Linux image names.
        {"Effect": "Allow", "Action": ["ssm:GetParameter", "ssm:GetParameters"], "Resource": f"arn:aws:ssm:{REGION}::parameter/aws/service/*"},
        {"Effect": "Allow", "Action": ["iam:Get*", "iam:List*", "iam:CreateRole", "iam:DeleteRole", "iam:TagRole", "iam:UpdateAssumeRolePolicy",
                                       "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:SimulatePrincipalPolicy", "iam:CreateInstanceProfile",
                                       "iam:DeleteInstanceProfile", "iam:AddRoleToInstanceProfile", "iam:RemoveRoleFromInstanceProfile"],
         "Resource": roles + profiles},
        {"Effect": "Allow", "Action": ["iam:AttachRolePolicy", "iam:DetachRolePolicy"], "Resource": roles,
         "Condition": {"ArnLike": {"iam:PolicyARN": "arn:aws:iam::aws:policy/service-role/AWSLambda*ExecutionRole"}}},
        {"Effect": "Allow", "Action": "iam:PassRole", "Resource": roles + [IAM + "ChurchAppsRole"],
         "Condition": {"StringEquals": {"iam:PassedToService": ["lambda.amazonaws.com", "ec2.amazonaws.com"]}}},
    ]
    if stage == "Prod":
        # The database client review reads the configuration of every stack that may still use the old databases.
        stacks = [f"{app}-{s}" for app, (_, stages) in TARGETS.items() for s in stages if (app, s) != ("api", "Prod")]
        statements.append({"Effect": "Allow", "Action": "cloudformation:ListStackResources", "Resource": [CFN + s + "/*" for s in stacks]})
        statements.append({"Effect": "Allow", "Action": ["lambda:GetFunctionConfiguration", "lambda:ListAliases", "lambda:ListVersionsByFunction"],
                           "Resource": [LAMBDA + "function:" + s + "-*" for s in stacks]})
        backups = [f"arn:aws:s3:::api-prod-{kind}-{ACCOUNT}-{REGION}" for kind in ("church-rolling", "directory")]
        statements.append({"Effect": "Deny", "Action": ["s3:DeleteObject", "s3:DeleteObjectVersion", "s3:DeleteBucket",
                                                        "s3:PutLifecycleConfiguration"], "Resource": backups + [b + "/*" for b in backups]})
    return {"Type": "AWS::IAM::Role", "Properties": {
        "RoleName": "github-api-" + stage + "-maintenance",
        # The longest maintenance job may run for 100 minutes.
        "MaxSessionDuration": 7200,
        "AssumeRolePolicyDocument": {"Version": "2012-10-17", "Statement": [trust]},
        "Policies": [{"PolicyName": "Maintenance", "PolicyDocument": {"Version": "2012-10-17", "Statement": statements}}]}}


def audit_role():
    # Neither object contents nor application credentials are accessible.
    buckets = [f"arn:aws:s3:::api-prod-{kind}-{ACCOUNT}-{REGION}" for kind in ("church-rolling", "directory")]
    return {"Type": "AWS::IAM::Role", "Properties": {
        "RoleName": "github-api-Prod-storage-audit",
        "AssumeRolePolicyDocument": {"Version": "2012-10-17", "Statement": [{
            "Effect": "Allow", "Principal": {"Federated": PROVIDER_ARN}, "Action": "sts:AssumeRoleWithWebIdentity",
            "Condition": {"StringEquals": {PROVIDER + ":aud": "sts.amazonaws.com",
                                           PROVIDER + ":sub": "repo:ChurchApps/Api:ref:refs/heads/main"}}}]},
        "Policies": [{"PolicyName": "Audit", "PolicyDocument": {
            "Version": "2012-10-17", "Statement": [
                {"Effect": "Allow", "Action": ["s3:GetBucketPublicAccessBlock", "s3:GetBucketPolicyStatus",
                  "s3:GetEncryptionConfiguration", "s3:GetBucketVersioning"], "Resource": buckets},
                {"Effect": "Allow", "Action": "s3:ListBucket", "Resource": buckets,
                 "Condition": {"StringLike": {"s3:prefix": "production/*"}}},
                {"Effect": "Allow", "Action": ["rds:DescribeDBInstances", "cloudwatch:GetMetricStatistics"],
                 "Resource": "*", "Condition": {"StringEquals": {"aws:RequestedRegion": REGION}}}
            ]}}]}}


def deploy(tier):
    assert tier in ("demo", "Prod")
    assert os.environ["GITHUB_REPOSITORY"] == "ChurchApps/Api" and os.environ["GITHUB_REF"] == "refs/heads/main"
    assert aws("sts", "get-caller-identity")["Account"] == ACCOUNT
    # Shared with the other deployments. Never create, replace or retag the trust provider here.
    provider = aws("iam", "get-open-id-connect-provider", "--open-id-connect-provider-arn", PROVIDER_ARN)
    assert "sts.amazonaws.com" in provider["ClientIDList"]
    roles = {}
    for app, (_, stages) in TARGETS.items():
        for stage in stages:
            if (stage == "Prod") != (tier == "Prod"):
                continue
            stack = app + "-" + stage
            current = aws("cloudformation", "list-stack-resources", "--stack-name", stack)
            resources = {r["LogicalResourceId"]: r for r in current["StackResourceSummaries"]}
            roles[stack.replace("-", "")] = resource(app, stage, resources)
            print("Prepared scoped role for", stack)
    for name, site in WEB.items():
        if site["tier"] == tier:
            repo = json.loads(subprocess.check_output(["gh", "api", "repos/ChurchApps/" + site["repo"]]))
            roles[name.replace("-", "")] = web_role(name, repo["id"], repo["owner"]["id"])
            print("Prepared scoped role for", name)
    roles["ApiMaintenance"] = maintenance_role(tier)
    if tier == "Prod":
        roles["StorageAudit"] = audit_role()
    with tempfile.TemporaryDirectory() as d:
        path = Path(d) / "roles.json"
        path.write_text(json.dumps({"Resources": roles}))
        aws("cloudformation", "deploy", "--stack-name", "churchapps-github-releases-" + tier,
            "--template-file", str(path), "--capabilities", "CAPABILITY_NAMED_IAM", "--no-fail-on-empty-changeset")
    print("Provisioned", len(roles), "release roles")


if __name__ == "__main__":
    deploy(sys.argv[1])
