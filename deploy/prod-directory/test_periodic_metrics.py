"""Only aggregate platform status, timer stages and duration can leave this report."""
import contextlib
from datetime import datetime, timedelta, timezone
import io
import json
import unittest
from unittest.mock import patch

import metrics

END = datetime(2026, 12, 16, 23, 0, tzinfo=timezone.utc)
PRIVATE = "fixture-private-id"


def sample(record, minutes=9):
    ts = int((END - timedelta(minutes=minutes)).timestamp() * 1000)
    return {"timestamp": ts, "message": json.dumps({**record, "requestId": PRIVATE})}


def system(status, duration, kind="platform.report"):
    return {"type": kind, "record": {"status": status, "requestId": PRIVATE, "errorType": PRIVATE, "metrics": {"durationMs": duration}}}


class PeriodicMetricsTests(unittest.TestCase):
    def test_status_by_completion_minute_uses_only_json_reports_and_fixed_jobs(self):
        def aws(*args):
            self.assertEqual(args[:2], ("logs", "filter-log-events"))
            self.assertEqual(args[args.index("--max-items")+1], "3000")
            self.assertEqual(args[args.index("--start-time")+1], str(int(END.timestamp() - 7200)*1000))
            self.assertEqual(args[args.index("--end-time")+1], str(int(END.timestamp())*1000))
            pattern = args[args.index("--filter-pattern")+1]
            group = args[args.index("--log-group-name")+1]
            if group == "/aws/lambda/api-Prod-web":
                if "SLOW_PENDING" in pattern:
                    return {"events": [
                        sample({"message": "SLOW_PENDING abcdef1234567890"}, 10),
                        sample({"message": "SLOW_PENDING " + PRIVATE}),
                    ]}
                if "SLOW_MANIFEST_PENDING" in pattern:
                    return {"events": [
                        sample({"message": "SLOW_MANIFEST_PENDING 20000ms waiting=files:" + PRIVATE}, 10),
                        sample({"message": PRIVATE}),
                    ]}
                self.assertIn("platform.report", pattern)
                self.assertNotIn("ERROR", pattern)
                return {"events": [
                    sample(system("timeout", 29999.99)), sample(system("timeout", 29990)),
                    sample(system("timeout", 30000, "platform.runtimeDone")),
                    sample(system("error", PRIVATE), 39), sample(system("failure", 13.9), 39),
                    sample(system("success", 1234)), sample(system(PRIVATE, 1234)),
                    sample(system("error", 1234), 0), sample(system("timeout", 1), 121),
                    sample({"type": "platform.report", "record": PRIVATE}),
                    sample({"message": "fake timeout " + PRIVATE}), {"timestamp": 99, "message": PRIVATE},
                ]}
            self.assertEqual(group, "/aws/lambda/api-Prod-timer15Min")
            self.assertIn("[job]", pattern)
            return {"NextToken": PRIVATE, "events": [
                sample({"message": "[job] scanReminders success in 1500ms result: " + PRIVATE}),
                sample({"message": "[job] scanReminders failed in 2ms /" + PRIVATE}),
                sample({"message": "[job] " + PRIVATE + " failed in 321ms"}),
                sample({"message": "[job] otherJob success in 123ms"}),
                sample({"message": "[job] escalation starting: " + PRIVATE}),
            ]}

        with patch.object(metrics, "registered_handlers", return_value={"abcdef1234567890": "FixtureController-12"}), \
                patch.object(metrics, "aws", aws), contextlib.redirect_stdout(io.StringIO()) as out:
            metrics.periodic_health(END)
        self.assertEqual(out.getvalue().splitlines(), [
            "Completion metrics web partial False",
            "Completion 2026-12-16T22:21Z web {'error': 1, 'failure': 1, 'maxMs': 14}",
            "Completion 2026-12-16T22:51Z web {'timeout': 2, 'maxMs': 30000}",
            "Completion metrics pending partial False",
            "Completion 2026-12-16T22:50Z FixtureController-12 {'waiting': 1}",
            "Completion 2026-12-16T22:51Z FixtureController-12 {'timeout': 1}",
            "Completion metrics manifest partial False",
            "Completion 2026-12-16T22:50Z manifest {'waiting': 1}",
            "Completion 2026-12-16T22:51Z manifest {'timeout': 1}",
            "Completion metrics timer15Min partial True",
            "Completion 2026-12-16T22:51Z scanReminders {'success': 1, 'maxMs': 1500, 'failed': 1}",
        ])

    def test_duration_maxima_share_the_existing_minute_query(self):
        query = []
        def aws(*args):
            self.assertEqual(args[:2], ("cloudwatch", "get-metric-data"))
            query.append(json.loads(args[args.index("--metric-data-queries")+1]))
            return {"MetricDataResults": []}
        with patch("run.config", return_value={"Environment": {"Variables": {"JWT_SECRET": PRIVATE}}}), \
                patch.object(metrics, "aws", aws), patch.object(metrics, "handler_health"), \
                patch.object(metrics, "periodic_health"), patch.object(metrics, "login_health"):
            metrics.report()
        self.assertEqual(len(query), 2)
        stats = {item["Label"]: item["MetricStat"] for item in query[0]}
        for key in ["web.Duration", "Prod-api.IntegrationLatency"]:
            self.assertEqual(stats[key]["Stat"], "Maximum")
            self.assertEqual(stats[key]["Period"], 60)

    def test_template_map_uses_registered_paths_and_only_emits_source_locations(self):
        from hashlib import sha256
        from pathlib import Path
        body = '@controller("/module/example/")\n  @httpGet("/")\n  @httpPost("/:id")'
        with patch.object(Path, "glob", return_value=[Path("ExampleController.ts")]), \
                patch.object(Path, "read_text", return_value=body):
            tags = metrics.registered_handlers()
        self.assertEqual(tags, {
            sha256(b"GET /module/example").hexdigest()[:16]: "ExampleController-2",
            sha256(b"POST /module/example/:id").hexdigest()[:16]: "ExampleController-3",
        })

    def test_hostmap_timing_only_counts_the_internal_route(self):
        result = {"events": [
            sample({"message": "TIMING GET /membership/domains/hostmap 200 490ms"}),
            sample({"message": "SLOW GET /membership/domains/hostmap 200 25300ms"}),
            sample({"message": "SLOW GET /membership/domains/" + PRIVATE + " 200 1060ms"}),
        ]}
        with patch.object(metrics, "aws", return_value=result), contextlib.redirect_stdout(io.StringIO()) as out:
            metrics.login_health(END, hostmap=True)
        self.assertIn("Host map ms 22:51 TIMING 2xx count 1 p50 490", out.getvalue())
        self.assertIn("Host map ms 22:51 SLOW 2xx count 1 p50 25300", out.getvalue())
        self.assertNotIn(PRIVATE, out.getvalue())
