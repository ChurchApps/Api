"""Minute-level health around a cutover, without request or log contents."""

from datetime import datetime, timezone, timedelta
import json
from run import aws, names


def report():
    from storage import signing
    from run import config
    directory = signing(config("api-Prod-web"))[0]
    relays = [directory.replace("directory", kind) for kind in ("directory", "church-store", "church-pilot", "ironwood-store")]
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

    for name in names + relays:
        for key in ["Invocations", "Errors", "Throttles"]:
            add("Lambda", key, "FunctionName", name)
        if name.startswith("api-Prod-timer") or name in ("api-Prod-sesFeedback", "api-Prod-web"):
            add("Lambda", "Duration", "FunctionName", name, "Maximum")
    for name in relays:
        add("Lambda", "Duration", "FunctionName", name, "p95")
    for key in ["Count", "5XXError"]:
        add("ApiGateway", key, "ApiName", "Prod-api", "SampleCount" if key == "Count" else "Sum")
    add("ApiGateway", "IntegrationLatency", "ApiName", "Prod-api", "Maximum")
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
            if n or label == "Prod-api.5XXError" or label.endswith(".Errors"):
                minutes.setdefault(timestamp, {})[label] = int(n)
    for stamp, counts in sorted(minutes.items()):
        print("Traffic", stamp, counts)
    # Nightly tasks can fall entirely inside a maintenance window. Include
    # their most recent cycle independently of the short traffic interval.
    nightly = [q for q in queries if q["Label"].startswith(("timerMidnight.", "timerScheduledTasks."))]
    daily = aws(
        "cloudwatch",
        "get-metric-data",
        "--start-time",
        (end - timedelta(hours=25)).isoformat(),
        "--end-time",
        end.isoformat(),
        "--metric-data-queries",
        json.dumps(nightly),
    )
    for series in daily["MetricDataResults"]:
        for stamp, count in zip(series["Timestamps"], series["Values"]):
            print("Daily timer", stamp, queries[int(series["Id"][1:])]["Label"], int(count))
    handler_health()
    periodic_health(end)
    login_health(end)
    login_health(end, hostmap=True)


def registered_handlers():
    """Map template fingerprints to source labels only. No log values become labels."""
    from hashlib import sha256
    from pathlib import Path
    import re

    def segment(value):
        # Match InversifyExpressServer.mergePaths, including slash-only routes.
        part = value if value.startswith(("/", ".")) else "/" + value
        return part[:-1] if value.endswith("/") else part

    tags = {}
    for path in Path("src/modules").glob("*/controllers/*Controller.ts"):
        body = path.read_text()
        base = re.search(r'@controller\("([^"]+)"', body)
        if not base:
            continue
        for route in re.finditer(r'@http(Get|Post|Put|Delete|Patch)\("([^"]*)"', body):
            template = route[1].upper() + " " + segment(base[1]) + segment(route[2])
            tag = sha256(template.encode()).hexdigest()[:16]
            tags[tag] = path.stem + "-" + str(body.count("\n", 0, route.start()) + 1)
    return tags


def periodic_health(end):
    """Two hours of completion minutes. Lambda metrics instead use invocation time."""
    from collections import Counter, defaultdict
    import math
    import re

    jobs = ("escalateDelivery", "individualEmails", "approvalDigests", "automationRetries",
            "workflowSnoozed", "scheduledRules", "scanReminders", "commonsSyncOutput",
            "reapStaleConnections", "conversationCleanup", "archiveIdleChurches")
    start = end - timedelta(hours=2)
    # Non-success system reports are WARN with JSON logging. They can be
    # absent from the ERROR filter. Count only report, never runtimeDone too.
    timed_out = {}
    handlers = registered_handlers()
    for suffix, pattern in (
        ("web", '{ ($.type = "platform.report") && ($.record.status != "success") }'),
        ("web", '"SLOW_PENDING"'),
        ("web", '"SLOW_MANIFEST_PENDING"'),
        ("timer15Min", '"[job]"'),
    ):
        result = aws("logs", "filter-log-events", "--log-group-name", "/aws/lambda/api-Prod-" + suffix,
                     "--start-time", str(int(start.timestamp() * 1000)), "--end-time", str(int(end.timestamp() * 1000)),
                     "--filter-pattern", pattern, "--max-items", "3000")
        manifest = "SLOW_MANIFEST_PENDING" in pattern
        slow = "SLOW_PENDING" in pattern
        seen = set()
        rows = defaultdict(Counter)
        for item in result.get("events", []):
            try:
                stamp = datetime.fromtimestamp(item["timestamp"] / 1000, timezone.utc)
                event = json.loads(item["message"])
            except (ValueError, TypeError, KeyError, OverflowError, OSError):
                continue
            if not start <= stamp < end or not isinstance(event, dict):
                continue
            minute = stamp.strftime("%Y-%m-%dT%H:%MZ")
            if slow:
                message = event.get("message")
                match = isinstance(message, str) and re.fullmatch(r"SLOW_PENDING ([0-9a-f]{16}|unmatched)", message)
                if not match:
                    continue
                handler = handlers.get(match[1], "unidentified")
                rows[minute, handler]["waiting"] += 1
                request = event.get("requestId")
                if isinstance(request, str) and request in timed_out and request not in seen:
                    rows[timed_out[request], handler]["timeout"] += 1
                    seen.add(request)
                continue
            if manifest:
                # Match in memory only. Never output IDs, messages or provider details.
                message = event.get("message")
                if not isinstance(message, str) or not message.startswith("SLOW_MANIFEST_PENDING "):
                    continue
                rows[minute, "manifest"]["waiting"] += 1
                request = event.get("requestId")
                if isinstance(request, str) and request in timed_out:
                    rows[timed_out.pop(request), "manifest"]["timeout"] += 1
                continue
            if suffix == "web":
                record = event.get("record")
                if event.get("type") != "platform.report" or not isinstance(record, dict):
                    continue
                status = record.get("status")
                if status not in ("error", "failure", "timeout"):
                    continue
                details = record.get("metrics")
                duration = details.get("durationMs") if isinstance(details, dict) else None
                counts = rows[minute, "web"]
                request = record.get("requestId")
                if status == "timeout" and isinstance(request, str) and request:
                    timed_out[request] = minute
            else:
                # Only INFO or ERROR completions may be present. Ignore
                # everything after the duration, including any result payload.
                message = event.get("message")
                match = isinstance(message, str) and re.match(r"^\[job\] (\w+) (success|failed) in (\d{1,7})ms\b", message)
                if not match or match[1] not in jobs:
                    continue
                counts = rows[minute, match[1]]
                status, duration = match[2], int(match[3])
            counts[status] += 1
            if type(duration) in (int, float) and 0 <= duration <= 1000000 and math.isfinite(duration):
                counts["maxMs"] = max(counts["maxMs"], math.ceil(duration))
        print("Completion metrics", "manifest" if manifest else "pending" if slow else suffix, "partial", bool(result.get("NextToken")))
        for (minute, category), counts in sorted(rows.items()):
            print("Completion", minute, category, dict(counts))


def access_categories(message):
    # Fixed labels only. Never emit a resource, parameter, key, principal,
    # endpoint, request ID, message or other value extracted from a log.
    if not any(x in message for x in ("AccessDenied", "not authorized to perform")):
        return []
    operations = (
        "ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath",
        "kms:Decrypt", "lambda:InvokeFunction", "execute-api:ManageConnections",
        "s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:ListBucket",
        "ses:SendEmail", "ses:SendRawEmail", "polly:SynthesizeSpeech",
        "sns:Publish", "sqs:SendMessage", "logs:PutLogEvents", "xray:PutTraceSegments",
        "logs:DescribeLogStreams", "logs:CreateLogGroup", "logs:CreateLogStream",
    )
    import re
    op = next((key for key in operations if re.search(re.escape(key) + r"\b", message, re.I)), "unknown action")
    labels = [op, "API runtime" if "api-Prod-sqlite-runtime" in message else "other or unspecified role"]
    for token in (
        "gocurriculumClientSecret", "gocurriculumFeeds", "googleDriveClientSecret",
        "onedriveClientSecret", "connectionString", "jwtSecret", "encryptionKey",
        "api-Prod-directory", "api-Prod-church-store", "api-Prod-ironwood-store",
        "api-Prod-church-pilot", "api-Prod-signed-", "churchapps-content", "@connections", "AwsHelper.readParameter",
        "SsmParameters", "S3Client", "AccessDeniedException", "AccessDeniedError",
        "ssm:", "lambda:", "logs:", "s3:", "ses:", "execute-api:", "sns:", "kms:",
        "xray:", "cloudwatch:", "sqs:", "secretsmanager:", "sts:", "dynamodb:",
        "GetParameter", "GetParameters", "InvokeFunction", "InvokeAsync", "PutObject", "SendEmail",
        "GetSecretValue", "FilterLogEvents", "StartQuery", "DescribeLogGroups", "GetLogEvents",
        "GetQueryResults", "ListObjects", "GetObject", "AssumeRole", "PutMetricData", "Publish",
        "client-ssm", "client-s3", "client-cloudwatch-logs", "client-lambda", "client-ses",
        "parameter/", "not authorized to perform", "identity-based policy", "explicit deny",
        "api-Prod-web", "SermonController", "AccessDenied:", "AwsHelper", "Ssm",
        "ChurchStore", "DemoDirectoryPool", "EnvironmentBase", "Sentry", "apihelper",
        "log-group:API_prod", "log-group:undefined", "log-group:api_prod", "log-group:API_Prod",
    ):
        if token in message:
            labels.append(token)
    return labels


def relay_failure(message):
    # Only the fixed SDK transport categories can reach the aggregate report.
    import re
    match = re.search(r"\bSQLite relay SDK (church|directory) (reset|abort|timeout|other) (fresh|reused)\b", message)
    return "SDK " + " ".join(match.groups()) if match else None


def handler_health():
    from collections import Counter

    end = datetime.now(timezone.utc)
    from pathlib import Path

    controllers = {path.stem for path in Path("src/modules").glob("*/controllers/*Controller.ts")}
    repos = {path.stem for path in Path("src/modules").glob("*/repositories/*Repo.ts")}
    for suffix in ["timerWebhooks", "timer15Min", "timerMidnight", "timerScheduledTasks", "sesFeedback", "web"]:
        totals = Counter()
        denied = Counter()
        denied_minutes = Counter()
        unscoped = Counter()
        # Only fixed category names and counts leave the private runner.
        markers = {
            "timeout": ["Task timed out", "Status: timeout", "Runtime.TimeoutError"],
            "memory": ["OutOfMemory", "heap limit", "signal: killed"],
            "init": ["Runtime.ImportModuleError", "Cannot find module", "Cannot find package"],
            "database": ["SQLITE_", "ER_", "Kysely", "DatabaseError"],
            "missing table": ["no such table", "ER_NO_SUCH_TABLE"],
            "connection": ["ECONN", "ETIMEDOUT", "socket hang up"],
            "access": ["AccessDenied", "not authorized to perform"],
            "type": ["TypeError", "ReferenceError"],
            "directory": ["Demo SQLite directory", "DIRECTORY_ERROR", "directory unavailable"],
            "busy": ["SQLITE_BUSY", "TRANSACTION_EXPIRED"],
            "constraints": ["ER_DUP_ENTRY", "SQLITE_CONSTRAINT"],
            "rejected": ["STORE_REJECTED"],
            "transport": ["Demo church storage unavailable", "directory relay unavailable"],
            "tenant storage": ["Demo church storage", "Production church storage", "SQLite worker unavailable"],
            "invalid session": ["INVALID_SESSION"],
            "unhandled": ["Unhandled error:"],
            "missing scope": ["tenant query requires an assigned church"],
            "conflicting scope": [
                "Bound church differs from the current church",
                "Cannot mix transaction backends",
            ],
            "invalid church": ["Noncanonical", "Outside production church storage", "Internal church"],
            "user session": ["Unauthorized", "invalid token", "jwt expired"],
            "unread counts": ["loadMyUnread", "loadNewCounts", "/messaging/notifications/unreadCount"],
            "notification list": ["NotificationController.loadMy", "/messaging/notifications/my"],
            "socket reset": ["ECONNRESET", "socket hang up"],
            "request timeout": ["ETIMEDOUT", "TimeoutError"],
            "request abort": ["AbortError", "ABORT_ERR"],
            "throttled": ["TooManyRequestsException", "Rate exceeded"],
            "syntax": ["SyntaxError", "ParseError"],
            "invalid input": ["ValidationError", "BadRequest", "Invalid time value"],
            "church query": ["DemoDialect", "DemoConnection.executeQuery"],
            "directory query": ["DirectoryConnection", "DemoDirectoryPool"],
            "tenant": ["Tenant job failed"],
            "job failure": ["failed in ", "failed:"],
            "assignment": ["storage assignment"],
            "record": ["could not record run"],
            "delivery": ["webhookDeliveries starting"],
            "notifications": ["scheduledNotifications starting"],
            "completed": ["scheduledNotifications success"],
            "start": ["START RequestId:"],
            "error": ["Invoke Error", "Status: error"],
        }
        result = aws(
            "logs",
            "filter-log-events",
            "--log-group-name",
            "/aws/lambda/api-Prod-" + suffix,
            "--start-time",
            str(int((end - timedelta(minutes=20)).timestamp() * 1000)),
            "--end-time",
            str(int(end.timestamp() * 1000)),
            *(["--filter-pattern", "ERROR"] if suffix == "web" else []),
            "--max-items",
            "3000",
        )
        for item in result.get("events", []):
            msg = item["message"]
            if label := relay_failure(msg):
                totals[label] += 1
            categories = access_categories(msg)
            if categories:
                denied.update(categories)
                stamp = datetime.fromtimestamp(item["timestamp"] / 1000, timezone.utc)
                denied_minutes[stamp.strftime("%H:%M")] += 1
            if "tenant query requires an assigned church" in msg:
                for name in controllers | repos:
                    if name + "." in msg:
                        unscoped[name] += 1
            if "Unhandled error:" in msg or "DIRECTORY_ERROR" in msg or "Tenant job failed" in msg:
                for name in controllers:
                    if name + "." in msg:
                        totals[name] += 1
            for key, strings in markers.items():
                if any(marker in msg for marker in strings):
                    totals[key] += 1
        if denied:
            print("Denied actions", suffix, dict(denied))
            print("Denied by minute", suffix, dict(denied_minutes))
        if unscoped:
            print("Missing scopes", suffix, dict(unscoped))
        print("Handler categories", suffix, dict(totals), "partial", bool(result.get("NextToken")))


def login_health(end, hostmap=False):
    """Aggregate durations for two fixed routes. Never output request contents."""
    import re
    from collections import defaultdict
    from math import ceil

    result = aws(
        "logs",
        "filter-log-events",
        "--log-group-name",
        "/aws/lambda/api-Prod-web",
        "--start-time",
        str(int((end - timedelta(hours=2)).timestamp() * 1000)),
        "--end-time",
        str(int(end.timestamp() * 1000)),
        "--filter-pattern",
        '"GET" "hostmap"' if hostmap else '"POST" "login"',
        "--max-items",
        "3000",
    )
    groups = defaultdict(list)
    for event in result.get("events", []):
        match = re.search(
            r"\b(SLOW|TIMING) GET /membership/domains/hostmap/? (\d{3}) (\d{1,9})ms\b" if hostmap else
            r"\b(SLOW|TIMING) POST (?:/membership)?(?:/users)?/login/? (\d{3}) (\d{1,9})ms\b", event["message"]
        )
        if match:
            stamp = datetime.fromtimestamp(event["timestamp"] / 1000, timezone.utc)
            groups[(stamp.strftime("%H:%M"), match[1], "2xx" if match[2].startswith("2") else "other")].append(
                int(match[3])
            )
    label = "Host map" if hostmap else "Login"
    print(label + " metrics partial", bool(result.get("NextToken")))
    for key, values in sorted(groups.items()):
        values.sort()
        print(
            label + " ms",
            *key,
            "count",
            len(values),
            "p50",
            values[ceil(len(values) * 0.5) - 1],
            "p95",
            values[ceil(len(values) * 0.95) - 1],
            "max",
            values[-1],
        )
