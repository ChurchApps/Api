"""Production backup metadata and RDS inventory. No object reads or access to application secrets."""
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


def databases():
    # The former MySQL databases are retired. Names stay out of the public log.
    rows = aws("rds", "describe-db-instances", "--query",
               "DBInstances[?Engine=='mysql'||Engine=='mariadb'||Engine=='aurora-mysql'].DBInstanceIdentifier")
    print("MySQL-compatible RDS instances", len(rows), "expected 0")
    return ["Inspect unexpected RDS instances"] if rows else []


def main(now):
    # Both checks always run, so one can never hide the other.
    problems = []
    for check in (lambda: coverage(now), databases):
        try:
            problems += check()
        except Exception as error:
            print("A check stopped early")
            problems.append(str(error) or type(error).__name__)
    if problems:
        raise SystemExit("\n".join(problems))
    print("Backup coverage and RDS checks passed")


if __name__ == "__main__":
    if aws("sts", "get-caller-identity")["Account"] != ACCOUNT:
        raise RuntimeError("Unexpected AWS account")
    main(datetime.now(timezone.utc))
