"""Minute-level health around a cutover, without request or log contents."""

from datetime import datetime, timezone, timedelta
import json
from run import aws, names


def report():
    queries = []

    def add(namespace, metric, dimension, value, stat="Sum"):
        queries.append(
            dict(
                Id=f"m{len(queries)}",
                Label=value.removeprefix("api-Prod-") + "." + metric,
                MetricStat=dict(
                    Metric=dict(
                        Namespace="AWS/" + namespace,
                        MetricName=metric,
                        Dimensions=[dict(Name=dimension, Value=value)],
                    ),
                    Period=60,
                    Stat=stat,
                ),
            )
        )

    for name in names + ["api-Prod-directory"]:
        for key in ["Invocations", "Errors", "Throttles"]:
            add("Lambda", key, "FunctionName", name)
    for key in ["Count", "5XXError"]:
        add("ApiGateway", key, "ApiName", "Prod-api", "SampleCount" if key == "Count" else "Sum")
    end = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    data = aws(
        "cloudwatch",
        "get-metric-data",
        "--start-time",
        (end - timedelta(minutes=15)).isoformat(),
        "--end-time",
        end.isoformat(),
        "--metric-data-queries",
        json.dumps(queries),
    )
    minutes = {}
    for series in data["MetricDataResults"]:
        if series["StatusCode"] != "Complete":
            print("Incomplete metric", series["Id"])
        label = queries[int(series["Id"][1:])]["Label"]
        for timestamp, n in zip(series["Timestamps"], series["Values"]):
            if n or label in ("Prod-api.5XXError", "directory.Errors", "web.Errors"):
                minutes.setdefault(timestamp, {})[label] = int(n)
    for stamp, counts in sorted(minutes.items()):
        print("Traffic", stamp, counts)
