"""Offline failure injection. No AWS account or application secrets required."""

from contextlib import ExitStack
import json
import re
from pathlib import Path
import unittest
from unittest.mock import patch
import switch
import run


class SwitchTests(unittest.TestCase):
    def test_live_directory_requires_dedicated_api_roles(self):
        def config(role=run.runtime_role, **env):
            return {"Role": role, "Environment": {"Variables": {"PROD_DIRECTORY_SQLITE": "1", **env}}}

        run.verify_runtime({"web": config(), "timer": config()})
        for other in [
            config(run.transfer_role),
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

    def test_render(self):
        template = json.loads(Path("deploy/template.json").read_text())
        # Current deployments have no database credentials. The legacy
        # converter must reject them and only accept a pre-cutover fixture.
        with self.assertRaisesRegex(RuntimeError, "Not the expected MySQL configuration"):
            switch.render(template)
        for resource in template["Resources"].values():
            if resource["Type"] != "AWS::Lambda::Function":
                continue
            env = resource["Properties"]["Environment"]["Variables"]
            self.assertFalse(any(k.endswith("_CONNECTION_STRING") for k in env))
            for module in run.modules:
                parameter = "Ssm" + module.title() + "ApiConnectionString"
                template["Parameters"][parameter] = {"Type": "String"}
                env[module.upper() + "_CONNECTION_STRING"] = {"Ref": parameter}
        affected = switch.render(template)
        self.assertEqual(len(affected), 9)
        for n in affected:
            env = template["Resources"][n]["Properties"]["Environment"]["Variables"]
            self.assertEqual(env["PROD_DIRECTORY_SQLITE"], "1")
            self.assertFalse(any(k.endswith("_CONNECTION_STRING") for k in env))
        with self.assertRaises(RuntimeError):
            switch.render(template)

    def test_preview(self):
        fn = dict(
            LogicalResourceId="Worker",
            ResourceType="AWS::Lambda::Function",
            Action="Modify",
            Replacement="False",
            Details=[dict(Target=dict(Name="Environment"))],
        )
        ref = dict(ChangeSource="ResourceAttribute", Evaluation="Dynamic", CausingEntity="Worker.Arn")
        rule = dict(fn, LogicalResourceId="Timer", ResourceType="AWS::Events::Rule", Details=[ref])
        permission = dict(
            rule,
            LogicalResourceId="Permit",
            ResourceType="AWS::Lambda::Permission",
            Replacement="Conditional",
            Details=[ref, dict(ref, CausingEntity="Timer.Arn")],
        )
        switch.validate_changes([permission, rule, fn], {"Worker"})
        for bad in [
            dict(rule, Action="Remove"),
            dict(rule, Details=[]),
            dict(rule, Details=[dict(ref, Evaluation="Static")]),
            dict(rule, Replacement="True"),
            dict(rule, Details=[dict(ref, CausingEntity="Other.Arn")]),
        ]:
            with self.assertRaises(RuntimeError):
                switch.validate_changes([fn, bad], {"Worker"})
        with self.assertRaises(RuntimeError):
            switch.validate_changes([dict(fn, Details=[dict(Target=dict(Name="Code"))])], {"Worker"})

    def run_cutover(self, failure=None):
        calls = []
        paused = set()
        mode = "mysql"
        configs = {
            name: dict(Timeout=30, Environment=dict(Variables={"CHURCH_STORE_REGISTRATIONS": "1"}))
            for name in switch.names
        }

        def stop(n):
            paused.add(n)
            if failure == "pause" and n.endswith("-migrate"):
                raise ValueError("pause")

        def resume(n):
            paused.discard(n)
            calls.append(("resume", mode))

        def export_verses(*args, frozen):
            if not frozen:
                self.assertFalse(paused)
                return {"total": 122}
            self.assertEqual(paused, set(switch.names))
            if failure == "verses":
                raise ValueError("verses")
            return {"total": 123}

        def seed(*args):
            self.assertEqual(args[-1], {"total": 123})
            self.assertEqual(paused, set(switch.names))
            calls.append(("seed", mode))
            if failure == "seed":
                raise ValueError("seed")

        def aws(*args):
            nonlocal mode
            if args[1] == "execute-change-set":
                self.assertEqual(paused, set(switch.names))
                self.assertIn(("seed", "mysql"), calls)
                if failure == "execute":
                    raise ValueError("execute")
                mode = "sqlite"

        mocks = dict(
            changes=lambda *_: "plan",
            discard=lambda *_: None,
            state=lambda *_: mode,
            settle=lambda *_: mode,
            verify=lambda *_: {"versionedBackupWorker": 2, "version": 8},
            auth=lambda *_: "mock",
            invoke=lambda *_: None,
            drill=lambda *_: None,
            export_verses=export_verses,
            block=stop,
            resume=resume,
            seed=seed,
            concurrency=lambda n: 0 if n in paused else None,
            aws=aws,
        )
        with ExitStack() as stack:
            stack.enter_context(patch.multiple(switch, **mocks))
            stack.enter_context(patch.object(switch.time, "sleep"))
            stack.enter_context(patch.object(switch.signal, "signal"))
            if failure:
                with self.assertRaises(ValueError):
                    switch.promote(None, configs, False)
            else:
                switch.promote(None, configs, False)
        self.assertEqual(paused, set())
        self.assertEqual(calls.count(("resume", "mysql" if failure else "sqlite")), 9)

    def test_success_and_precommit_failures(self):
        for scenario in [None, "pause", "verses", "seed", "execute"]:
            with self.subTest(scenario=scenario):
                self.run_cutover(scenario)
