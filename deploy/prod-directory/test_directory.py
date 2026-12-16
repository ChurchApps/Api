"""Offline failure injection. No AWS account or application secrets required."""

import re
from pathlib import Path
import unittest
import run


class DirectoryTests(unittest.TestCase):
    def test_live_directory_requires_dedicated_api_roles(self):
        def config(role=run.runtime_role, **env):
            return {"Role": role, "Environment": {"Variables": {"PROD_DIRECTORY_SQLITE": "1", **env}}}

        run.verify_runtime({"web": config(), "timer": config()})
        for other in [
            config("shared-role"),
            config(DEMO_DIRECTORY_SQLITE="1"),
            config(PROD_DIRECTORY_SQLITE="0"),
            config(MEMBERSHIP_CONNECTION_STRING="legacy"),
        ]:
            with self.assertRaisesRegex(RuntimeError, "Unexpected SQLite API runtime"):
                run.verify_runtime({"web": config(), "timer": other})

    def test_worker_destinations(self):
        template = Path("deploy/prod-directory/stack.yml").read_text()
        worker = template.split("  WorkerRole:", 1)[1].split("  Profile:", 1)[0]
        writes = worker.split("Action: s3:PutObject", 1)[1].split("Condition:", 1)[0]
        keys = re.findall(r"\$\{Bucket.Arn\}/([^']+)", writes)
        expected = [
            f"production/{slot}{name}.sqlite" for slot in ["", "weekly/"] for name in ["shared", "verses"]
        ]
        self.assertCountEqual(keys, expected + ["bootstrap/${Token}/test/*"])
        self.assertIn("'s3:x-amz-server-side-encryption': AES256", worker)

    def test_unsupported_restore_input_rejected_before_aws(self):
        for args in ({}, {"shared": 1, "verses": 1, "urls": {}}):
            with self.assertRaisesRegex(RuntimeError, "Invalid restore request"):
                run.invoke_restore(None, None, args)
