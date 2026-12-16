"""Production backup metadata and RDS observation. No object reads or access to application secrets."""
from datetime import datetime, timedelta, timezone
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


def coverage(now):
    directory = bucket("directory")
    for db in ("shared", "verses", "lessons"):
        for prefix in ("", "weekly/"):
            item = directory[prefix + db + ".sqlite"]
            age = now - datetime.fromisoformat(item["LastModified"])
            print(prefix + db, "hours since upload", int(age.total_seconds() / 3600))
            assert age < timedelta(days=8), "Inspect overdue weekly rotation"
    data = bucket("church-rolling")
    def files(slot):
        return {k.split("/", 1)[1] for k in data if k.startswith(slot + "/") and k.endswith(".sqlite")}
    current, weekly, archive = files("churches"), files("weekly"), files("archive")
    print("Current, weekly, archive", len(current), len(weekly), len(archive))
    # A concurrent new registration can be between its two uploads.
    missing = [k for k in current - weekly - archive
               if now - datetime.fromisoformat(data["churches/" + k]["LastModified"]) > timedelta(hours=1)]
    print("Current churches without a weekly snapshot after one hour", len(missing))
    assert current and weekly and not missing, "Review church backup coverage"


def observations(points, end):
    hours = {end - timedelta(hours=i) for i in range(1, 169)}
    complete, active = set(), set()
    for p in points:
        t = datetime.fromisoformat(p["Timestamp"])
        if t not in hours:
            continue
        if p["SampleCount"] >= 60:
            complete.add(t)
        if p["Maximum"] > 0:
            active.add(t)
    return len(complete), len(active)


def report(now):
    end = (now - timedelta(minutes=10)).replace(minute=0, second=0, microsecond=0)
    instances = [d for d in aws("rds", "describe-db-instances")["DBInstances"] if d["Engine"] in ("mysql", "mariadb", "aurora-mysql")]
    print("Regional MySQL-compatible instances", len(instances))
    for db in instances:
        points = aws("cloudwatch", "get-metric-statistics", "--namespace", "AWS/RDS",
                     "--metric-name", "DatabaseConnections", "--dimensions", "Name=DBInstanceIdentifier,Value=" + db["DBInstanceIdentifier"],
                     "--start-time", (end-timedelta(days=7)).isoformat(), "--end-time", end.isoformat(),
                     "--period", "3600", "--statistics", "Maximum", "SampleCount")["Datapoints"]
        complete, active = observations(points, end)
        print("Full hours", complete, "of 168. Hours with connections", active, "through", end.isoformat())
        eligible = end - timedelta(days=7) >= datetime(2026, 12, 16, 19, tzinfo=timezone.utc) and complete == 168 and active == 0
        print("Ready for final client inventory and snapshot review", eligible)


if __name__ == "__main__":
    assert aws("sts", "get-caller-identity")["Account"] == ACCOUNT
    now = datetime.now(timezone.utc)
    report(now)
    coverage(now)
