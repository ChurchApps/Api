"""Offline checks for the directory role patch. No AWS access."""
from pathlib import Path
import unittest

import access

REVIEWED = {stage: Path(f"deploy/{stage}-directory/stack.yml").read_text() for stage in ("demo", "prod")}


def deployed(reviewed):
    before, role, after = access.split(reviewed)
    # Installed stacks carry the expanded boot script instead of its marker.
    after = after.replace("          #INSTALL", "          set -e\n          echo installed")
    return before + access.START + access.without_rotation(role) + access.END + after


class AccessTests(unittest.TestCase):
    def test_only_the_worker_role_changes_and_a_repeat_is_a_no_op(self):
        for stage, reviewed in REVIEWED.items():
            with self.subTest(stage):
                live = deployed(reviewed)
                self.assertNotIn("biweekly", live)
                result = access.patch(live, reviewed)
                old, new = access.split(live), access.split(result)
                self.assertEqual((old[0], old[2]), (new[0], new[2]))
                self.assertEqual(new[1], access.split(reviewed)[1])
                self.assertIn("echo installed", result)
                self.assertEqual(access.patch(result, reviewed), result)

    def test_the_first_production_template_gets_every_reviewed_permission(self):
        reviewed = REVIEWED["prod"]
        before, role, after = access.split(reviewed)
        first = access.as_installed(role)
        self.assertEqual(first.count("s3:PutObject"), 1)
        self.assertEqual([line.split("/production/")[1].strip(" '\n") for line in first.splitlines(True)
                          if "/production/" in line], ["shared.sqlite", "weekly/shared.sqlite"])
        live = before + access.START + first + access.END + after.replace("          #INSTALL", "          echo installed")
        result = access.split(access.patch(live, reviewed))
        self.assertEqual(result[1], role)
        self.assertEqual((result[0], result[2]), (access.split(live)[0], access.split(live)[2]))
        # A partly listed or extended role is still unknown.
        for other in (first.replace("shared.sqlite", "extra.sqlite", 1), first + "              - Effect: Allow\n"):
            with self.assertRaises(SystemExit):
                access.patch(before + access.START + other + access.END + after, reviewed)

    def test_unknown_live_permissions_stop_the_update(self):
        for reviewed in REVIEWED.values():
            live = deployed(reviewed).replace("/weekly/shared.sqlite", "/weekly/other.sqlite")
            with self.assertRaises(SystemExit):
                access.patch(live, reviewed)
            with self.assertRaises(SystemExit):
                access.patch("Resources: {}\n", reviewed)


if __name__ == "__main__":
    unittest.main()
