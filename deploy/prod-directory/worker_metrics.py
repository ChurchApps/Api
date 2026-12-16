"""Time-aligned registration worker, relay and REST gateway counters. No invocations or log reads."""

from datetime import datetime, timedelta, timezone
import json
import math
import re
from run import account, aws, check


def queries(instance, volume):
    result = []

    def add(label, namespace, name, stat, dimension, value, period=60):
        result.append(dict(Id=label, MetricStat=dict(
            Metric=dict(Namespace="AWS/" + namespace, MetricName=name, Dimensions=[dict(Name=dimension, Value=value)]),
            Stat=stat, Period=period)))

    for label, name, stat in (
        ("requests", "Count", "SampleCount"), ("errors5xx", "5XXError", "Sum"), ("apiP95ms", "Latency", "p95")
    ):
        add(label, "ApiGateway", name, stat, "ApiName", "Prod-api")
    for prefix, function in (("old", "church-store"), ("a", "signed-a-church-store"), ("b", "signed-b-church-store")):
        # Query each slot independently, avoiding any need to read the live signing configuration.
        for label, name, stat in (("Calls", "Invocations", "Sum"), ("P95ms", "Duration", "p95"),
                                  ("MaxMs", "Duration", "Maximum"), ("Throttled", "Throttles", "Sum")):
            add(prefix + label, "Lambda", name, stat, "FunctionName", "api-Prod-" + function)
    for label, name, stat in (("timerCalls", "Invocations", "Sum"), ("timerMaxMs", "Duration", "Maximum"),
                              ("timerErrors", "Errors", "Sum")):
        add(label, "Lambda", name, stat, "FunctionName", "api-Prod-timer15Min")
    for label, name, stat in (
        ("cpuPct", "CPUUtilization", "Average"), ("cpuCredits", "CPUCreditBalance", "Minimum"),
        ("surplusCredits", "CPUSurplusCreditBalance", "Maximum"),
        ("ebsByteCreditsPct", "EBSByteBalance%", "Minimum"), ("ebsIopsCreditsPct", "EBSIOBalance%", "Minimum"),
    ):
        add(label, "EC2", name, stat, "InstanceId", instance, 300)
    for label, name in (
        ("statusFailed", "StatusCheckFailed"), ("hostIopsExceeded", "InstanceEBSIOPSExceededCheck"),
        ("hostThroughputExceeded", "InstanceEBSThroughputExceededCheck")
    ):
        add(label, "EC2", name, "Maximum", "InstanceId", instance)
    for label, name, stat in (
        ("readMiBs", "VolumeReadBytes", "Sum"), ("writeMiBs", "VolumeWriteBytes", "Sum"),
        ("readIops", "VolumeReadOps", "Sum"), ("writeIops", "VolumeWriteOps", "Sum"),
        ("queue", "VolumeQueueLength", "Average"), ("stalled", "VolumeStalledIOCheck", "Maximum"),
        ("volIopsExceeded", "VolumeIOPSExceededCheck", "Maximum"),
        ("volThroughputExceeded", "VolumeThroughputExceededCheck", "Maximum"),
        ("readMs", "VolumeAvgReadLatency", "Average"), ("writeMs", "VolumeAvgWriteLatency", "Average")
    ):
        add(label, "EBS", name, stat, "VolumeId", volume)
    return result


def report(call=aws, now=None):
    check(call("sts", "get-caller-identity", "--query", "Account") == account, "Unexpected account")
    hosts = call("ec2", "describe-instances", "--filters", "Name=tag:Name,Values=api-Prod-church-store",
                 "Name=instance-state-name,Values=running", "--query",
                 "Reservations[].Instances[].{id:InstanceId,private:PublicIpAddress==`null`,"
                 "data:BlockDeviceMappings[?DeviceName=='/dev/sdf' && Ebs.DeleteOnTermination==`false`].Ebs.VolumeId}")
    check(len(hosts) == 1 and hosts[0]["private"] and len(hosts[0]["data"]) == 1, "Unexpected retained storage")
    instance, volume = hosts[0]["id"], hosts[0]["data"][0]
    check(re.fullmatch("i-[0-9a-f]{17}", instance) and re.fullmatch("vol-[0-9a-f]{17}", volume), "Invalid identifiers")
    metrics = queries(instance, volume)
    end = (now or datetime.now(timezone.utc)).replace(second=0, microsecond=0)
    start = end - timedelta(minutes=60)
    data = call("cloudwatch", "get-metric-data", "--start-time", start.isoformat(), "--end-time", end.isoformat(),
                "--metric-data-queries", json.dumps(metrics))
    rows = {start + timedelta(minutes=n): {} for n in range(60)}
    expected = {m["Id"]: m["MetricStat"]["Period"] for m in metrics}
    missing = set(expected)
    check(not data.get("NextToken"), "Truncated metric result")
    for series in data["MetricDataResults"]:
        key = series["Id"]
        check(key in missing, "Duplicate or unknown series")
        if series["StatusCode"] != "Complete" or not series["Values"]:
            continue
        check(len(series["Timestamps"]) == len(series["Values"]), "Mismatched samples")
        for stamp, n in zip(series["Timestamps"], series["Values"]):
            time = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
            check(time in rows and math.isfinite(n) and n >= 0 and key not in rows[time], "Invalid sample")
            if key.endswith("MiBs"):
                n /= 60 * 1024**2
            elif key.endswith("Iops"):
                n /= 60
            rows[time][key] = round(n, 2)
        missing.remove(key)

    print("UTC bucket starts. Absent samples are unknown. Recent CloudWatch data may be delayed.")
    print("Five-minute metrics:", " ".join(k for k, period in expected.items() if period == 300))
    print("No complete series:", " ".join(sorted(missing)) or "none")
    for stamp, row in rows.items():
        print(stamp.isoformat(), " ".join(f"{k}={row[k]}" for k in expected if k in row) or "missing")
    for minutes in [5, 15, 60]:
        recent = list(rows.values())[-minutes:]
        paired = [r for r in recent if "requests" in r and "errors5xx" in r]
        total = sum(r["requests"] for r in paired)
        errors = sum(r["errors5xx"] for r in paired)
        print(f"Paired minutes {len(paired)}/{minutes}", "requests", total if paired else "unknown",
              "5xx", errors if paired else "unknown", "error %", round(100 * errors / total, 2) if total else "unknown")


if __name__ == "__main__":
    report()
