import json
import unittest
import roles


class TestRole(unittest.TestCase):
    def test_deployers(self):
        for app, (repo, stages) in roles.TARGETS.items():
            for stage in stages:
                resources = {"ServerlessDeploymentBucket": {"PhysicalResourceId": "fixture-code", "ResourceType": "AWS::S3::Bucket"}}
                for i in range({"api": 9, "ask-api": 1, "lessons-api": 5}[app]):
                    resources[str(i)] = {"PhysicalResourceId": f"{app}-{stage}-timerScheduledTasks{i}", "ResourceType": "AWS::Lambda::Function"}
                for kind in ["AWS::ApiGateway::RestApi", "AWS::ApiGatewayV2::Api"]:
                    resources[kind] = {"PhysicalResourceId": "test00000", "ResourceType": kind}
                resources["timer"] = {"PhysicalResourceId": "fixture-timer", "ResourceType": "AWS::Events::Rule"}
                result = roles.resource(app, stage, resources)["Properties"]
                events = [s for s in result["Policies"][0]["PolicyDocument"]["Statement"] if "events:DescribeRule" in s["Action"]]
                self.assertEqual(events[0]["Resource"], [f"arn:aws:events:{roles.REGION}:{roles.ACCOUNT}:rule/fixture-timer"])
                trust = result["AssumeRolePolicyDocument"]["Statement"][0]["Condition"]
                self.assertEqual(trust["StringEquals"][roles.PROVIDER + ":aud"], "sts.amazonaws.com")
                for sub in trust["StringLike"][roles.PROVIDER + ":sub"]:
                    self.assertTrue(sub.startswith(f"repo:ChurchApps/{repo}:ref:refs/"))
                    self.assertNotIn("heads/*", sub)
                doc = result["Policies"][0]["PolicyDocument"]
                for rule in doc["Statement"]:
                    self.assertNotIn("*", rule["Resource"] if type(rule["Resource"]) is list else [rule["Resource"]])
                    self.assertNotIn("iam:CreateRole", rule["Action"])
                    self.assertNotIn("iam:PutRolePolicy", rule["Action"])
                    self.assertNotIn("cloudformation:DeleteStack", rule["Action"])
                    self.assertNotIn("connectionstring", json.dumps(rule).lower())
                    if "iam:PassRole" in rule["Action"]:
                        self.assertIn(f"/{app}-{stage}-", rule["Resource"])
                        self.assertEqual(rule["Condition"]["StringEquals"]["iam:PassedToService"], "lambda.amazonaws.com")

    def test_web_deployers(self):
        for name, site in roles.WEB.items():
            result = roles.web_role(name, 22, 11)["Properties"]
            self.assertEqual(result["RoleName"], f"github-{name}-release")
            subjects = result["AssumeRolePolicyDocument"]["Statement"][0]["Condition"]["StringLike"][roles.PROVIDER + ":sub"]
            self.assertIn(f"repo:ChurchApps/{site['repo']}:ref:refs/heads/main", subjects)
            self.assertIn(f"repo:ChurchApps@11/{site['repo']}@22:ref:refs/heads/main", subjects)
            self.assertEqual(any("refs/tags/" in s for s in subjects), site["tier"] == "Prod")
            for rule in result["Policies"][0]["PolicyDocument"]["Statement"]:
                self.assertIn(rule["Resource"].removesuffix("/*").split(":")[-1],
                              [site["bucket"], "distribution/" + site["distribution"], "function/" + site.get("function", "")])
                self.assertFalse([a for a in rule["Action"] if "*" in a or a.startswith("iam:")])
                self.assertEqual("s3:DeleteObject" in rule["Action"], "s3:PutObject" in rule["Action"] and bool(site.get("prune")))

    def test_monitor(self):
        perms = roles.audit_role()["Properties"]["Policies"][0]["PolicyDocument"]
        self.assertNotIn("GetObject", json.dumps(perms))
        self.assertNotIn("Delete", json.dumps(perms))
        read = perms["Statement"][-1]
        self.assertEqual(set(read["Action"]), {"rds:DescribeDBInstances", "cloudwatch:GetMetricStatistics"})
        self.assertEqual(read["Condition"], {"StringEquals": {"aws:RequestedRegion": roles.REGION}})
