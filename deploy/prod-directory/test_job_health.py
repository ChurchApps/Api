from contextlib import redirect_stdout
import io
import sqlite3
import unittest
import job_health as health

NOW = 1_800_000_000
JOBS = {"webhookDeliveries": health.MINUTE, "scanReminders": health.HALF_HOUR, "dunningEmails": health.DAY}


def runs(name, *history):
    return [dict(jobName=name, status=status, started=str(NOW - minutes * 60)) for minutes, status in history]


GOOD = {
    "webhookDeliveries": runs("webhookDeliveries", (1, "success")),
    "scanReminders": runs("scanReminders", (20, "success")),
    "dunningEmails": runs("dunningEmails", (23 * 60, "success")),
}


class JobHealthTest(unittest.TestCase):
    def problems(self, **changed):
        rows = [row for group in {**GOOD, **changed}.values() for row in group]
        with redirect_stdout(io.StringIO()):
            return health.problems(JOBS, rows, NOW)

    def test_quiet_when_every_job_is_on_time(self):
        self.assertEqual(self.problems(), [])

    def test_daily_job_that_failed_or_never_started(self):
        self.assertIn("dunningEmails failed", self.problems(dunningEmails=runs("dunningEmails", (60, "failed"), (1500, "success")))[0])
        self.assertIn("dunningEmails is overdue", self.problems(dunningEmails=runs("dunningEmails", (27 * 60, "success")))[0])

    def test_frequent_jobs_alert_on_repeated_failures_only(self):
        self.assertEqual(self.problems(webhookDeliveries=runs("webhookDeliveries", (1, "failed"), (2, "failed"), (3, "success"))), [])
        self.assertEqual(len(self.problems(webhookDeliveries=runs("webhookDeliveries", (1, "failed"), (2, "failed"), (3, "failed")))), 1)
        self.assertEqual(len(self.problems(scanReminders=runs("scanReminders", (5, "failed"), (35, "failed")))), 1)
        self.assertEqual(len(self.problems(webhookDeliveries=runs("webhookDeliveries", (20, "success")))), 1)

    def test_weekend_job_may_rest_all_week_but_not_skip_one(self):
        jobs = {"screenReadiness": health.WEEKEND}
        self.assertEqual(health.problems(jobs, runs("screenReadiness", (118 * 60, "success")), NOW), [])
        self.assertIn("screenReadiness is overdue", health.problems(jobs, runs("screenReadiness", (7 * 24 * 60, "success")), NOW)[0])

    def test_unreleased_job_is_not_an_alert_but_no_records_at_all_is(self):
        self.assertEqual(self.problems(scanReminders=[]), [])
        self.assertEqual(health.problems(JOBS, [], NOW), ["No scheduled job has run"])

    def test_every_job_in_the_timer_file_has_a_schedule(self):
        source = health.SOURCE.read_text()
        jobs = health.schedule(source)
        named = set(health.re.findall(r'\b(?:runChurchJob|runGlobalJob|JobRunHelper\.run)\("([a-zA-Z]+)"', source))
        self.assertEqual(set(jobs), named)
        self.assertEqual(jobs["scheduledNotifications"], health.MINUTE)
        self.assertEqual(jobs["scanReminders"], health.HALF_HOUR)
        self.assertEqual(jobs["screenReadiness"], health.WEEKEND)
        self.assertEqual(jobs["commonsNightly"], health.DAY)
        self.assertEqual(jobs["workflowOverdue"], health.DAY)

    def test_query_returns_the_latest_three_runs_of_each_job(self):
        db = sqlite3.connect(":memory:")
        db.row_factory = sqlite3.Row
        db.execute("CREATE TABLE jobRuns(jobName TEXT, status TEXT, startedAt TEXT)")
        for minute in range(5):
            db.execute("INSERT INTO jobRuns VALUES('a','success',?)", (f"2026-12-22 05:0{minute}:00",))
        rows = [dict(r) for r in db.execute(health.QUERY)]
        self.assertEqual(len(rows), 3)
        self.assertEqual(int(rows[0]["started"]) - int(rows[2]["started"]), 120)


if __name__ == "__main__":
    unittest.main()
