"""Offline failure injection. No AWS account or application secrets required."""

from contextlib import ExitStack
import json
from pathlib import Path
import unittest
from unittest.mock import patch
import switch


class SwitchTests(unittest.TestCase):
    def test_render(self):
        template = json.loads(Path("deploy/template.json").read_text())
        affected = switch.render(template)
        self.assertEqual(len(affected), 9)
        for n in affected:
            env = template["Resources"][n]["Properties"]["Environment"]["Variables"]
            self.assertEqual(env["PROD_DIRECTORY_SQLITE"], "1")
            self.assertFalse(any(k.endswith("_CONNECTION_STRING") for k in env))
        with self.assertRaises(RuntimeError):
            switch.render(template)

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

        def seed(*args):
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
            verse_source=lambda *_: {"verseDigest": None},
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
        for scenario in [None, "pause", "seed", "execute"]:
            with self.subTest(scenario=scenario):
                self.run_cutover(scenario)
