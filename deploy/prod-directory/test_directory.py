"""Offline failure injection. No AWS account or application secrets required."""

import contextlib
import io
import re
from pathlib import Path
import unittest
from unittest.mock import patch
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

    def test_storage_signing_matches_the_active_slot(self):
        import storage

        env = {"JWT_SECRET": "fixture-user-secret"}
        web = {"Environment": {"Variables": env}}
        self.assertEqual(storage.signing(web)[0], "api-Prod-directory")
        previous = storage.auth(web)
        env.update(SQLITE_SIGNING_SLOT="a", SQLITE_SIGNING_KEY="d" * 64)
        self.assertEqual(storage.signing(web)[0], "api-Prod-signed-a-directory")
        signed = storage.auth(web)
        self.assertNotEqual(previous, signed)
        env["JWT_SECRET"] = "fixture-rotated-secret"
        self.assertEqual(signed, storage.auth(web))
        del env["SQLITE_SIGNING_KEY"]
        with self.assertRaisesRegex(RuntimeError, "Invalid directory signing"):
            storage.auth(web)

    def test_transport_report_only_emits_fixed_categories(self):
        import metrics

        for kind in ("reset", "abort", "timeout", "other"):
            label = metrics.relay_failure(f"prefix SQLite relay SDK directory {kind} reused private-suffix")
            self.assertEqual(label, f"SDK directory {kind} reused")
        self.assertEqual(metrics.relay_failure("SQLite relay SDK church reset fresh"), "SDK church reset fresh")
        self.assertIsNone(metrics.relay_failure("TimeoutError ECONNRESET"))
        self.assertIsNone(metrics.relay_failure("SQLite relay SDK directory private fresh"))

    def test_worker_destinations(self):
        template = Path("deploy/prod-directory/stack.yml").read_text()
        worker = template.split("  WorkerRole:", 1)[1].split("  Profile:", 1)[0]
        writes = worker.split("Action: s3:PutObject", 1)[1].split("Condition:", 1)[0]
        keys = re.findall(r"\$\{Bucket.Arn\}/([^']+)", writes)
        expected = [
            f"production/{slot}{name}.sqlite" for slot in ["", "weekly/", "biweekly/"] for name in ["shared", "verses"]
        ]
        self.assertCountEqual(keys, expected + ["bootstrap/${Token}/test/*"])
        reads = worker.split("Condition:", 1)[1]
        self.assertEqual(re.findall(r"Action: (.+)", reads), ["s3:GetObject"])
        self.assertCountEqual(re.findall(r"\$\{Bucket.Arn\}/([^']+)", reads),
                              ["production/weekly/shared.sqlite", "production/weekly/verses.sqlite"])
        self.assertIn("'s3:x-amz-server-side-encryption': AES256", worker)

    def test_restore_covers_the_two_week_copy_only_when_both_files_have_one(self):
        import storage

        for names, expected in (([], 2), (["shared"], 2), (["shared", "verses"], 3)):
            restored = []

            def aws(*args):
                self.assertEqual(args[1], "list-objects-v2")
                return {"Contents": [{"Key": f"production/biweekly/{n}.sqlite"} for n in names]} if names else {}

            with patch.object(storage, "aws", aws), patch.object(storage, "verify"), \
                    patch.object(storage, "sign", lambda key: "url"), \
                    patch.object(storage, "objects", lambda work, key: {"ContentLength": 1, "ChecksumSHA256": key}), \
                    patch.object(storage, "invoke_restore", lambda work, web, sources: restored.append(sources)), \
                    contextlib.redirect_stdout(io.StringIO()):
                storage.drill(None, None)
            self.assertEqual(len(restored), expected)

    def test_unsupported_restore_input_rejected_before_aws(self):
        for args in ({}, {"shared": 1, "verses": 1, "urls": {}}):
            with self.assertRaisesRegex(RuntimeError, "Invalid restore request"):
                run.invoke_restore(None, None, args)
