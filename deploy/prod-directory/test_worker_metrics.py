from contextlib import redirect_stdout
from datetime import datetime, timezone
import io
import json
import unittest
import worker_metrics as report


host = {"id": "i-" + "a" * 17, "private": True, "data": ["vol-" + "b" * 17]}
timestamp = "2026-12-16T21:00:00Z"


def point(key, n, status="Complete", stamp=timestamp):
    return dict(Id=key, StatusCode=status, Timestamps=[stamp], Values=[n], Label="sensitive")


class WorkerMetricsTest(unittest.TestCase):
    def invoke(self, series=(), hosts=(host,), account=report.account):
        def read(service, action, *args):
            if (service, action) == ("sts", "get-caller-identity"):
                return account
            if (service, action) == ("ec2", "describe-instances"):
                self.assertIn("Name=tag:Name,Values=api-Prod-church-store", args)
                self.assertIn("Name=instance-state-name,Values=running", args)
                self.assertIn("Ebs.DeleteOnTermination==`false`", args[-1])
                return hosts
            self.assertEqual((service, action), ("cloudwatch", "get-metric-data"))
            metrics = json.loads(args[-1])
            keys = {m["Id"]: m["MetricStat"] for m in metrics}
            self.assertEqual(len(metrics), len(keys))
            self.assertEqual(keys["requests"]["Stat"], "SampleCount")
            self.assertEqual(keys["cpuPct"]["Period"], 300)
            self.assertEqual(keys["readIops"]["Metric"]["Dimensions"][0]["Value"], host["data"][0])
            self.assertEqual(keys["statusFailed"]["Metric"]["Dimensions"][0]["Value"], host["id"])
            self.assertEqual(keys["aCalls"]["Metric"]["Dimensions"][0]["Value"], "api-Prod-signed-a-church-store")
            return dict(MetricDataResults=series)

        with redirect_stdout(io.StringIO()) as output:
            report.report(read, datetime(2026, 12, 16, 21, 2, 19, tzinfo=timezone.utc))
        return output.getvalue()

    def test_aggregate_in_utc_without_identifiers(self):
        output = self.invoke([point("readMiBs", 120 * 1024**2), point("writeIops", 600), point("cpuPct", 74.4956),
                              point("requests", 50), point("errors5xx", 2), point("statusFailed", 0),
                              point("aMaxMs", 9001), point("bMaxMs", 100, "PartialData")])
        for fact in ("readMiBs=2.0", "writeIops=10.0", "cpuPct=74.5", "statusFailed=0",
                     "Paired minutes 1/5 requests 50 5xx 2 error % 4.0", "aMaxMs=9001"):
            self.assertIn(fact, output)
        for private in ("sensitive", host["id"], host["data"][0], "bMaxMs="):
            self.assertNotIn(private, output)

    def test_missing_samples_never_establish_zero_errors(self):
        output = self.invoke([point("requests", 20), point("errors5xx", 0, stamp="2026-12-16T21:01:00Z")])
        self.assertIn("Paired minutes 0/5 requests unknown 5xx unknown", output)

    def test_rejects_ambiguous_worker_and_untrusted_series(self):
        for hosts in ([], [host, host], [{**host, "private": False}], [{**host, "data": []}]):
            with self.assertRaises(RuntimeError):
                self.invoke(hosts=hosts)
        with self.assertRaises(RuntimeError):
            self.invoke(account="other")
        for series in ([point("sensitive", 1)], [point("cpuPct", 0)] * 2, [point("requests", float("nan"))]):
            with self.assertRaises(RuntimeError):
                self.invoke(series)
