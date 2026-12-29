import contextlib
from datetime import timedelta
import io
import unittest
from unittest.mock import patch

import audit

END = audit.CUTOVER + audit.WINDOW + audit.LAG
MINUTE = audit.MINUTE


def instance(name):
    return dict(id=name, arn=f"arn:aws:rds:{audit.REGION}:{audit.ACCOUNT}:db:{name}",
                engine="mysql", status="available", created=(audit.CUTOVER - timedelta(days=70)).isoformat(),
                protected=True, encrypted=True, retention=7, cluster=None, source=None, replicas=[], pending=[],
                ignored="SENSITIVE-SENTINEL")


def sample(t, value=0, count=1):
    return {"Timestamp": t.isoformat(), "Maximum": value, "SampleCount": count}


class TestAudit(unittest.TestCase):
    def test_only_two_preexisting_ids_in_account_and_region(self):
        for rows in ([], [instance("one")], [instance(k) for k in "abc"],
                     [instance("one"), instance("one")], [instance("one"), instance("bad.name")],
                     [instance("one"), dict(instance("two"), arn="arn:aws:rds:eu-west-1:123:db:two")],
                     [instance("one"), dict(instance("two"), created=audit.CUTOVER.isoformat())]):
            with self.subTest(count=len(rows)), patch.object(audit, "aws", return_value=rows) as call:
                self.assertRaises(RuntimeError, audit.inventory)
                call.assert_called_once()

    def test_seven_complete_days_and_recent_samples_are_required(self):
        calls = []

        def metadata(*args):
            calls.append(args)
            if args[:2] == ("rds", "describe-db-instances"):
                self.assertNotIn("Endpoint", args[-1])
                self.assertNotIn("Master", args[-1])
                return [instance("church-apps"), instance("other-db")]
            self.assertEqual(args[:2], ("cloudwatch", "get-metric-statistics"))
            self.assertEqual(args[args.index("--namespace") + 1], "AWS/RDS")
            self.assertIn(args[args.index("--metric-name") + 1], [audit.CONNECTIONS, audit.ATTEMPTS])
            self.assertEqual(args[args.index("--period") + 1], "60")
            start = audit.datetime.fromisoformat(args[args.index("--start-time") + 1])
            stop = audit.datetime.fromisoformat(args[args.index("--end-time") + 1])
            self.assertLessEqual(stop-start, timedelta(days=1))
            return {"Datapoints": [sample(start + i * MINUTE) for i in reversed(range((stop-start)//MINUTE))]}

        with patch.object(audit, "aws", metadata), contextlib.redirect_stdout(io.StringIO()) as log:
            self.assertTrue(audit.report(END))
        self.assertIn("church-apps mysql", log.getvalue())
        self.assertNotIn("SENSITIVE-SENTINEL", log.getvalue())
        self.assertEqual(len(calls), 1 + 2 * 2 * 8)
        with patch.object(audit, "aws", metadata), contextlib.redirect_stdout(io.StringIO()):
            self.assertFalse(audit.describe_metric("church-apps", audit.CONNECTIONS, END-MINUTE))

    def test_aurora_pairs_stable_minutes_without_identifying_sessions(self):
        start = audit.CUTOVER
        stop = start + 4 * MINUTE
        observations = {
            audit.CONNECTIONS: [sample(start, 2), sample(start + MINUTE, 2), sample(start + 2*MINUTE, 0)],
            audit.ATTEMPTS: [sample(start - MINUTE, 5), sample(start, 0), sample(start + MINUTE, 1),
                             sample(start + 2*MINUTE, 1), sample(stop, 9)],
            "LoginFailures": [sample(start + 2*MINUTE, 0.01)],
            "SelectThroughput": [sample(start, 1), sample(start + MINUTE, 1, 2), sample(start + 3*MINUTE, 1)],
            "DMLThroughput": [sample(start, 0)],
            "DDLThroughput": [],
        }
        requested = set()
        def metadata(*args):
            self.assertEqual(args[:2], ("cloudwatch", "get-metric-statistics"))
            self.assertEqual(args[args.index("--dimensions") + 1], "Name=DBInstanceIdentifier,Value=aurora")
            self.assertEqual(args[args.index("--namespace") + 1], "AWS/RDS")
            self.assertEqual(args[args.index("--period") + 1], "60")
            metric = args[args.index("--metric-name") + 1]
            requested.add(metric)
            low = audit.datetime.fromisoformat(args[args.index("--start-time") + 1])
            high = audit.datetime.fromisoformat(args[args.index("--end-time") + 1])
            if metric not in (audit.CONNECTIONS, audit.ATTEMPTS):
                self.assertEqual((low, high), (start, stop))
            return {"Datapoints": [dict(row, ignored="SENSITIVE-SENTINEL") for row in observations[metric]
                                   if low <= audit.datetime.fromisoformat(row["Timestamp"]) < high]}

        db = dict(instance("aurora"), engine="aurora-mysql", cluster="SENSITIVE-SENTINEL")
        with patch.object(audit, "inventory", return_value=[db]), patch.object(audit, "aws", metadata), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertFalse(audit.report(stop + audit.LAG))
        self.assertEqual(requested, set(observations))
        log = out.getvalue()
        self.assertNotIn("SENSITIVE-SENTINEL", log)
        self.assertIn("Minutes with valid connections 3 of 4 most frequent positive maxima (count, minutes) [(2, 2)]", log)
        self.assertIn("ConnectionAttempts paired minutes 3 positive minutes 2 with positive connections 1 with zero connections 1", log)
        self.assertIn("LoginFailures paired minutes 1 positive minutes 1 with positive connections 0 with zero connections 1", log)
        self.assertIn("SelectThroughput paired minutes 1 positive minutes 3 with positive connections 1 "
                      "with zero connections 0 unpaired positive minutes 2", log)
        self.assertIn("DDLThroughput paired minutes 0 positive minutes 0", log)
        self.assertIn("DMLThroughput paired minutes 1 positive minutes 0", log)

    def test_aurora_cannot_pass_even_when_quiet_and_cluster_metadata_is_absent(self):
        db = dict(instance("aurora"), engine="aurora-mysql")
        all_zero = {audit.CUTOVER + i * MINUTE: 0 for i in range((END-audit.CUTOVER)//MINUTE)}
        with patch.object(audit, "inventory", return_value=[db]), \
                patch.object(audit, "samples", return_value=(all_zero, {})) as calls, \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertFalse(audit.report(END))
        self.assertEqual(calls.call_count, 6)
        for call in calls.call_args_list[2:]:
            self.assertEqual(call.args[2:], (END - audit.LAG - timedelta(days=1), END - audit.LAG))

    def test_invalid_or_missing_samples_cannot_fill_gaps_or_hide_positives(self):
        start = END - 6 * MINUTE
        rows = [sample(start-MINUTE, 6), sample(start), sample(start + MINUTE, 3),
                sample(start + MINUTE), sample(start + 2*MINUTE, 0, 2),
                sample(start + 3*MINUTE, -1), sample(start + 4*MINUTE, float("nan")),
                sample(start + 5*MINUTE, 9, 0), sample(END, 8)]
        with patch.object(audit, "aws", return_value={"Datapoints": rows}):
            known, active = audit.samples("one", audit.CONNECTIONS, start, END)
        self.assertEqual(known, {start: 0})
        self.assertEqual(active, {start + MINUTE: 3, start + 5*MINUTE: 9})

    def test_cutover_boundaries_and_unknown_data(self):
        for offset, label in ((-1, "before cutover"), (0, "at or after cutover")):
            t = audit.CUTOVER + MINUTE*offset
            with patch.object(audit, "samples", return_value=({t: 1}, {t: 1})), contextlib.redirect_stdout(io.StringIO()) as out:
                self.assertFalse(audit.describe_metric("one", audit.CONNECTIONS, END-MINUTE))
            self.assertIn(label, out.getvalue())
        with patch.object(audit, "samples", return_value=({}, {})), contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertFalse(audit.describe_metric("one", audit.CONNECTIONS, END))
        self.assertIn("unavailable", out.getvalue())
        self.assertIn("missing or ambiguous minutes 10080", out.getvalue())

    def test_attempts_alone_and_recent_or_stable_gaps_block_review(self):
        all_zero = {audit.CUTOVER + i * MINUTE: 0 for i in range((END-audit.CUTOVER)//MINUTE)}
        stale = {t: v for t, v in all_zero.items() if t < END-audit.LAG}
        gap = dict(all_zero)
        del gap[audit.CUTOVER]
        attempt = {END - MINUTE: 1}
        for attempts in ((stale, {}), (gap, {}), ({**all_zero, **attempt}, attempt)):
            with patch.object(audit, "inventory", return_value=[instance("one")]), \
                    patch.object(audit, "samples", side_effect=[(all_zero, {}), attempts]), \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertFalse(audit.report(END))

    def test_does_not_infer_periodic_clients_across_gaps_or_pre_cutover(self):
        start = audit.CUTOVER
        known = {start + i * MINUTE: int(i % 15 in (1, 2)) for i in range(-30, 60)}
        self.assertEqual(audit.cadence(known, start), (2, [(15, 3)], 3))
        del known[start+10*MINUTE]
        self.assertEqual(audit.cadence(known, start), (2, [], 2))

    def test_unsupported_engine_and_dependencies_require_separate_review(self):
        for change in (dict(engine="mariadb"), dict(source="source"), dict(cluster="cluster"),
                       dict(status="stopped"), dict(replicas=["replica"]), dict(pending=["class"]),
                       dict(retention=0), dict(encrypted=False)):
            with self.subTest(change=change), patch.object(audit, "inventory", return_value=[dict(instance("one"), **change)]), \
                    patch.object(audit, "describe_metric", return_value=True), contextlib.redirect_stdout(io.StringIO()):
                self.assertFalse(audit.report(END))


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

    def test_a_database_change_still_fails_but_never_hides_backup_ages(self):
        rows = [instance("lcs-demo")]
        with patch.object(audit, "bucket", self.objects({"weekly/shared.sqlite": 281}).get), \
                patch.object(audit, "aws", return_value=rows), contextlib.redirect_stdout(io.StringIO()) as out:
            with self.assertRaises(SystemExit) as stopped:
                audit.main(END)
        self.assertIn("Inspect overdue weekly/shared", stopped.exception.code)
        self.assertIn("RDS inventory changed", stopped.exception.code)
        self.assertIn("weekly/shared hours since upload 281", out.getvalue())
        self.assertIn("found 1 expected 2. lcdprod2-instance-1 absent. lcs-demo present.", out.getvalue())

    def test_unreadable_backups_fail_and_the_database_report_still_runs(self):
        with patch.object(audit, "bucket", side_effect=AssertionError), \
                patch.object(audit, "report", return_value=False) as report, contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(SystemExit) as stopped:
                audit.main(END)
        self.assertEqual(stopped.exception.code, "AssertionError")
        report.assert_called_once()

    def test_healthy_run_passes(self):
        with patch.object(audit, "bucket", self.objects({}).get), patch.object(audit, "report", return_value=False), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            audit.main(END)
        self.assertIn("gates passed", out.getvalue())
