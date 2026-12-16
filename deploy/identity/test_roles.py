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
                result = roles.resource(app, stage, resources)["Properties"]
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
