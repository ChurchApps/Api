"""Production backup metadata and RDS observation. No object reads or access to application secrets."""
from collections import Counter
from datetime import datetime, timedelta, timezone
import math
import re
from roles import aws, ACCOUNT, REGION


def bucket(kind):
    name = f"api-prod-{kind}-{ACCOUNT}-{REGION}"
    def call(op, *args):
        return aws("s3api", op, "--expected-bucket-owner", ACCOUNT, "--bucket", name, *args)
    block = call("get-public-access-block")["PublicAccessBlockConfiguration"]
    assert all(block[k] for k in ("BlockPublicAcls", "IgnorePublicAcls", "BlockPublicPolicy", "RestrictPublicBuckets"))
    assert call("get-bucket-policy-status")["PolicyStatus"]["IsPublic"] is False
    assert call("get-bucket-versioning").get("Status") is None
    rules = call("get-bucket-encryption")["ServerSideEncryptionConfiguration"]["Rules"]
    assert rules and all(r["ApplyServerSideEncryptionByDefault"]["SSEAlgorithm"] in ("AES256", "aws:kms") for r in rules)
    rows = call("list-objects-v2", "--prefix", "production/").get("Contents", [])
    print(kind, "encrypted, private, unversioned. Production objects", len(rows))
    return {r["Key"][len("production/"):]: r for r in rows if r["Size"] > 0 and "SHA256" in r.get("ChecksumAlgorithm", [])}


OVERDUE = timedelta(days=8)


def coverage(now):
    # Report every slot before failing, so one problem can't hide another.
    problems = []
    directory = bucket("directory")
    for db in ("shared", "verses", "lessons"):
        for prefix in ("", "weekly/"):
            item = directory.get(prefix + db + ".sqlite")
            if not item:
                print(prefix + db, "missing, empty or without a checksum")
                problems.append("Inspect missing " + prefix + db)
                continue
            age = now - datetime.fromisoformat(item["LastModified"])
            print(prefix + db, "hours since upload", int(age.total_seconds() / 3600))
            if age >= OVERDUE:
                problems.append("Inspect overdue " + prefix + db)
        # Absent until the first weekly rotation after the slot was introduced.
        item = directory.get("biweekly/" + db + ".sqlite")
        print("biweekly/" + db, "last moved " + item["LastModified"] if item else "not created yet")
    data = bucket("church-rolling")
    def files(slot):
        return {k.split("/", 1)[1] for k in data if k.startswith(slot + "/") and k.endswith(".sqlite")}
    current, weekly, archive = files("churches"), files("weekly"), files("archive")
    print("Current, weekly, archive", len(current), len(weekly), len(archive))
    print("Two-week copies", len(files("biweekly")), "(created at each church's next weekly rotation)")
    # A concurrent new registration can be between its two uploads.
    missing = [k for k in current - weekly - archive
               if now - datetime.fromisoformat(data["churches/" + k]["LastModified"]) > timedelta(hours=1)]
    print("Current churches without a weekly snapshot after one hour", len(missing))
    if not current or not weekly or missing:
        problems.append("Review church backup coverage")
    # Archived churches stop rotating. Unassigned leftovers can too, so this is
    # a count to compare between runs and not a failure on its own.
    ages = [now - datetime.fromisoformat(data["weekly/" + k]["LastModified"]) for k in current & weekly - archive]
    print("Weekly church copies older than eight days", sum(age >= OVERDUE for age in ages), "of", len(ages),
          "oldest hours", int(max(ages, default=timedelta()).total_seconds() / 3600))
    return problems


CUTOVER = datetime(2026, 12, 16, 19, tzinfo=timezone.utc)
MINUTE = timedelta(minutes=1)
WINDOW = timedelta(days=7)
LAG = timedelta(minutes=10)
CONNECTIONS = "DatabaseConnections"
ATTEMPTS = "ConnectionAttempts"
AURORA_RATES = ("LoginFailures", "SelectThroughput", "DMLThroughput", "DDLThroughput")


KNOWN = ("lcdprod2-instance-1", "lcs-demo")


def inventory():
    # Only these two existing instances are in scope. No endpoints, usernames,
    # network configuration or environment variables in the CLI projection.
    rows = aws("rds", "describe-db-instances", "--query",
               "DBInstances[?Engine=='mysql'||Engine=='mariadb'||Engine=='aurora-mysql']."
               "{id:DBInstanceIdentifier,arn:DBInstanceArn,engine:Engine,status:DBInstanceStatus,"
               "created:InstanceCreateTime,protected:DeletionProtection,encrypted:StorageEncrypted,"
               "retention:BackupRetentionPeriod,cluster:DBClusterIdentifier,source:ReadReplicaSourceDBInstanceIdentifier,"
               "replicas:ReadReplicaDBInstanceIdentifiers,pending:keys(PendingModifiedValues || `{}`)}")
    if len(rows) != 2 or len({r["id"] for r in rows}) != 2:
        # New names stay out of the public log.
        print("RDS instances found", len(rows), "expected 2.",
              *(f"{name} {'present' if any(r['id'] == name for r in rows) else 'absent'}." for name in KNOWN))
        raise RuntimeError("RDS inventory changed. Reconfirm project scope before reporting activity.")
    for row in rows:
        if (not re.fullmatch(r"[A-Za-z][A-Za-z0-9-]{0,62}", row["id"])
                or row["arn"] != f"arn:aws:rds:{REGION}:{ACCOUNT}:db:{row['id']}"
                or row["engine"] not in ("mysql", "mariadb", "aurora-mysql")
                or datetime.fromisoformat(row["created"]) >= CUTOVER):
            raise RuntimeError("Unexpected RDS resource. Reconfirm scope.")
    return sorted(rows, key=lambda row: row["id"])


def samples(identifier, metric, start, end):
    # CloudWatch accepts at most 1,440 datapoints per request. Start is
    # inclusive, end exclusive. Each minute must have one unambiguous value.
    known, positive, seen = {}, {}, set()
    while start < end:
        stop = min(start + timedelta(days=1), end)
        points = aws("cloudwatch", "get-metric-statistics", "--namespace", "AWS/RDS",
                     "--metric-name", metric, "--dimensions", "Name=DBInstanceIdentifier,Value=" + identifier,
                     "--start-time", start.isoformat(), "--end-time", stop.isoformat(),
                     "--period", "60", "--statistics", "Maximum", "SampleCount")["Datapoints"]
        for point in points:
            time = datetime.fromisoformat(point["Timestamp"])
            if time < start or time >= stop or time.second or time.microsecond:
                continue
            value = point.get("Maximum")
            valid = type(value) in (int, float) and math.isfinite(value) and value >= 0
            if valid and value > 0:
                positive[time] = max(value, positive.get(time, 0))
            if time in seen or not valid or point.get("SampleCount") != 1:
                known.pop(time, None)
            else:
                known[time] = value
            seen.add(time)
        start = stop
    return known, positive


def cadence(known, start):
    # A run might contain different clients. Infer no starts across gaps.
    previous = onset = None
    intervals = Counter()
    longest = run = 0
    for time, value in sorted(known.items()):
        if time < start:
            continue
        if previous is None or time != previous + MINUTE:
            onset = None
            run = 0
        elif value > 0 and run == 0:
            if onset is not None:
                intervals[(time - onset) // MINUTE] += 1
            onset = time
        run = run + 1 if value > 0 else 0
        longest = max(longest, run)
        previous = time
    spacing = [(mins, count) for mins, count in intervals.most_common(3) if count >= 3]
    return longest, spacing, sum(intervals.values())


def describe_metric(identifier, metric, end, observations=None):
    stable_end = end - LAG
    start = stable_end - WINDOW
    known, positive = observations if observations is not None else samples(identifier, metric, start, end)
    stable_missing = WINDOW // MINUTE - sum(t < stable_end for t in known)
    after = max(start, CUTOVER)
    post = [t for t in positive if t >= after]
    latest = max(known, default=None)
    last_active = max(positive, default=None)
    past_hour = end - timedelta(hours=1)
    recent_seen = sum(t >= past_hour for t in known)
    recent_positive = sum(t >= past_hour for t in positive)
    fresh = latest is not None and latest >= stable_end
    print(metric, "latest valid minute", latest.isoformat() if latest else "unavailable",
          "maximum then", known.get(latest, "unknown"), "fresh within ten minutes", fresh,
          "peak in window", max(positive.values(), default=0) if known or positive else "unknown")
    print("Last positive minute", last_active.isoformat() if last_active else "none observed",
          ("before cutover" if last_active < CUTOVER else "at or after cutover") if last_active else "")
    print("First positive minute in post-cutover window", min(post).isoformat() if post else "none observed")
    print("Last hour including provisional minutes, valid", recent_seen, "of 60, positive", recent_positive)
    post_minutes = max(0, (end - after) // MINUTE)
    print("Stable seven-day window, missing or ambiguous minutes", stable_missing,
          "of", WINDOW // MINUTE, "post-cutover window positive", len(post),
          "valid", sum(t >= after for t in known), "of", post_minutes)
    longest, spacing, intervals = cadence(known, after)
    print("After cutover, longest positive run in minutes", longest,
          "repeated start spacings (minutes, occurrences)", spacing, "of", intervals, "intervals")
    return start >= CUTOVER and stable_missing == 0 and fresh and not positive


def aurora_activity(identifier, end):
    # Reuse the seven-day data for one-minute comparisons. Keep the shorter
    # diagnostic window clear of pre-cutover and provisional observations.
    stable_end = end - LAG
    history = stable_end - WINDOW
    connections = samples(identifier, CONNECTIONS, history, end)
    attempts = samples(identifier, ATTEMPTS, history, end)
    describe_metric(identifier, CONNECTIONS, end, connections)
    describe_metric(identifier, ATTEMPTS, end, attempts)
    start = max(CUTOVER, stable_end - timedelta(days=1))
    if start >= stable_end:
        print("Aurora has no stable post-cutover minutes yet.")
        return
    valid_connections = {t: n for t, n in connections[0].items() if start <= t < stable_end}
    counts = Counter(n for _, n in sorted(valid_connections.items()) if n > 0)
    print("Aurora stable comparison UTC", start.isoformat(), "to", stable_end.isoformat(), "exclusive.",
          "Minutes with valid connections", len(valid_connections), "of", (stable_end - start) // MINUTE,
          "most frequent positive maxima (count, minutes)", counts.most_common(3))

    for metric in (ATTEMPTS, *AURORA_RATES):
        known, positive = attempts if metric == ATTEMPTS else samples(identifier, metric, start, stable_end)
        paired = valid_connections.keys() & known.keys()
        active = {t: n for t, n in positive.items() if start <= t < stable_end}
        aligned = paired & active.keys()
        # Ambiguous values remain visible but cannot establish overlap or quiet.
        print(metric, "paired minutes", len(paired), "positive minutes", len(active),
              "with positive connections", sum(valid_connections[t] > 0 for t in aligned),
              "with zero connections", sum(valid_connections[t] == 0 for t in aligned),
              "unpaired positive minutes", len(active) - len(aligned),
              "last positive", max(active).isoformat() if active else "none observed")


def report(now):
    end = now.astimezone(timezone.utc).replace(second=0, microsecond=0)
    start = end - LAG - WINDOW
    print("Cutover checkpoint UTC", CUTOVER.isoformat(), "stable window", start.isoformat(),
          "to", (end - LAG).isoformat(), "provisional through", end.isoformat(), "exclusive")
    print("Earliest complete post-cutover window ends", (CUTOVER + WINDOW + LAG).isoformat())
    ready = []
    for db in inventory():
        standalone = not any(db[k] for k in ("cluster", "source", "replicas"))
        print("RDS", db["id"], db["engine"], "available", db["status"] == "available",
              "standalone", standalone, "pending changes", bool(db["pending"]),
              "deletion protection", db["protected"], "encrypted", db["encrypted"],
              "automated retention days", db["retention"])
        if db["engine"] == "aurora-mysql":
            aurora_activity(db["id"], end)
            print("Aurora requires separate client, cluster and recovery review.")
            connected = attempts = False
        else:
            connected = describe_metric(db["id"], CONNECTIONS, end)
            attempts = db["engine"] == "mysql" and describe_metric(db["id"], ATTEMPTS, end)
            if db["engine"] != "mysql":
                print("ConnectionAttempts unavailable for this engine. Separate review required.")
        candidate = (connected and attempts and standalone and db["status"] == "available"
                     and not db["pending"] and db["encrypted"] is True and db["retention"] > 0)
        print("RDS metadata permits client and snapshot review only", candidate)
        ready.append(candidate)
    return all(ready)


def main(now):
    # Backup ages come first. A database change must never hide them.
    problems, review = [], False
    for check in (coverage, report):
        try:
            result = check(now)
        except Exception as error:
            print(check.__name__, "stopped early")
            problems.append(str(error) or type(error).__name__)
            continue
        if check is coverage:
            problems += result
        else:
            review = result
    if problems:
        raise SystemExit("\n".join(problems))
    print("All RDS metadata and backup coverage gates passed for manual review", review)


if __name__ == "__main__":
    if aws("sts", "get-caller-identity")["Account"] != ACCOUNT:
        raise RuntimeError("Unexpected AWS account")
    main(datetime.now(timezone.utc))
