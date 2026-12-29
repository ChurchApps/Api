import contextlib
from datetime import datetime, timedelta, timezone
import io
import unittest
from unittest.mock import patch

import audit

END = datetime(2026, 12, 29, tzinfo=timezone.utc)


class TestCoverage(unittest.TestCase):
    def objects(self, hours):
        """Directory and church listings as bucket() returns them, with ages in hours."""
        def row(age):
            return {"LastModified": (END - timedelta(hours=age)).isoformat()}
        directory = {prefix + db + ".sqlite": row(1) for db in ("shared", "verses", "lessons") for prefix in ("", "weekly/")}
        churches = {slot + "/" + c + ".sqlite": row(1) for slot in ("churches", "weekly") for c in ("one", "two", "cold")}
        churches["archive/cold.sqlite"] = row(1)
        for key, age in hours.items():
            target = churches if key.split("/", 1)[-1] in ("one.sqlite", "two.sqlite", "cold.sqlite") else directory
            if age is None:
                del target[key]
            else:
                target[key] = row(age)
        return {"directory": directory, "church-rolling": churches}

    def check(self, hours):
        with patch.object(audit, "bucket", self.objects(hours).get), contextlib.redirect_stdout(io.StringIO()) as out:
            return audit.coverage(END), out.getvalue()

    def test_every_age_is_reported_and_every_overdue_file_named(self):
        self.assertEqual(self.check({})[0], [])
        self.assertEqual(self.check({"weekly/shared.sqlite": 191})[0], [])
        problems, log = self.check({"weekly/shared.sqlite": 281, "weekly/verses.sqlite": 192})
        self.assertEqual(problems, ["Inspect overdue weekly/shared", "Inspect overdue weekly/verses"])
        self.assertIn("weekly/shared hours since upload 281", log)
        self.assertIn("weekly/lessons hours since upload 1", log)
        self.assertIn("Current, weekly, archive 3 3 1", log)
        self.assertEqual(self.check({"shared.sqlite": 200})[0], ["Inspect overdue shared"])

    def test_missing_files_and_church_coverage_fail(self):
        self.assertEqual(self.check({"weekly/verses.sqlite": None})[0], ["Inspect missing weekly/verses"])
        self.assertEqual(self.check({"weekly/one.sqlite": None, "churches/one.sqlite": 2})[0],
                         ["Review church backup coverage"])

    def test_old_church_copies_are_counted_without_archived_churches_or_names(self):
        problems, log = self.check({"weekly/one.sqlite": 300, "weekly/cold.sqlite": 900})
        self.assertEqual(problems, [])
        self.assertIn("Weekly church copies older than eight days 1 of 2 oldest hours 300", log)
        self.assertNotIn(".sqlite", log)

    def test_any_database_fails_without_its_name_and_never_hides_backup_ages(self):
        for rows in (["SENSITIVE-SENTINEL"], ["SENSITIVE-SENTINEL", "other"]):
            with patch.object(audit, "bucket", self.objects({"weekly/shared.sqlite": 281}).get), \
                    patch.object(audit, "aws", return_value=rows), contextlib.redirect_stdout(io.StringIO()) as out:
                with self.assertRaises(SystemExit) as stopped:
                    audit.main(END)
            self.assertEqual(stopped.exception.code, "Inspect overdue weekly/shared\nInspect unexpected RDS instances")
            self.assertIn("weekly/shared hours since upload 281", out.getvalue())
            self.assertIn(f"instances {len(rows)} expected 0", out.getvalue())
            self.assertNotIn("SENSITIVE-SENTINEL", out.getvalue() + stopped.exception.code)

    def test_an_unreadable_check_fails_and_the_other_still_runs(self):
        with patch.object(audit, "bucket", side_effect=AssertionError), \
                patch.object(audit, "aws", return_value=[]) as call, contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(SystemExit) as stopped:
                audit.main(END)
        self.assertEqual(stopped.exception.code, "AssertionError")
        self.assertEqual(call.call_args.args[:2], ("rds", "describe-db-instances"))
        with patch.object(audit, "bucket", self.objects({}).get), patch.object(audit, "aws", side_effect=OSError("denied")), \
                contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(SystemExit) as stopped:
                audit.main(END)
        self.assertEqual(stopped.exception.code, "denied")

    def test_healthy_run_passes(self):
        with patch.object(audit, "bucket", self.objects({}).get), patch.object(audit, "aws", return_value=[]), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            audit.main(END)
        self.assertIn("checks passed", out.getvalue())
