"""Verify live directory operations and recovery from every retained generation."""

import re, hmac, json, pathlib, subprocess, time
from run import aws, check, invoke_restore, account

base = pathlib.Path("deploy/prod-directory")
stack = "api-prod-directory"
bucket = f"{stack}-{account}-us-east-2"
relay = "api-Prod-directory"


def signing(web):
    env = web["Environment"]["Variables"]
    slot = env.get("SQLITE_SIGNING_SLOT", "legacy")
    if slot == "legacy" and "SQLITE_SIGNING_KEY" not in env:
        return relay, env["JWT_SECRET"]
    key = env.get("SQLITE_SIGNING_KEY", "")
    check(slot in ("a", "b") and re.fullmatch("[0-9a-f]{64}", key) and key != env.get("JWT_SECRET"),
          "Invalid directory signing configuration")
    return "api-Prod-signed-" + slot + "-directory", key


def auth(web):
    _, secret = signing(web)
    check(len(secret) > 10, "Missing production relay secret")
    return hmac.digest(secret.encode(), b"api-Prod-directory/v1", "sha256").hex()


def call(work, web, request):
    body = json.dumps({"input": request, "until": int(time.time() * 1000) + 25000}, separators=(",", ":"))
    req = work / "probe"
    req.write_text(
        json.dumps({"body": body, "mac": hmac.digest(auth(web).encode(), body.encode(), "sha256").hex()})
    )
    reply = work / "probe-result"
    result = aws("lambda", "invoke", "--function-name", signing(web)[0], "--payload", "fileb://" + str(req), str(reply))
    check("FunctionError" not in result, "Directory relay request failed")
    data = json.loads(reply.read_text())
    check(data.get("ok") is True, "Directory reply failed")
    return data


def sign(key):
    return subprocess.check_output(["node", str(base / "sign.mjs"), key], text=True)


def objects(work, key):
    return aws("s3api", "head-object", "--bucket", bucket, "--key", key, "--checksum-mode", "ENABLED")


def two_week_copies():
    # Each file gets its first two-week copy at its next weekly rotation.
    root = "production/biweekly/"
    rows = aws("s3api", "list-objects-v2", "--bucket", bucket, "--prefix", root).get("Contents", [])
    keys = {row["Key"].removeprefix(root) for row in rows}
    return [name for name in ["shared", "verses"] if name + ".sqlite" in keys]


def prefix():
    details = aws("cloudformation", "describe-stacks", "--stack-name", stack)["Stacks"][0]
    check(
        details["EnableTerminationProtection"]
        and details["StackStatus"] in ["CREATE_COMPLETE", "UPDATE_COMPLETE"],
        "Unexpected directory stack state",
    )
    token = next(p["ParameterValue"] for p in details["Parameters"] if p["ParameterKey"] == "Token")
    return "bootstrap/" + token


def health(work, web, live=None, seed=None):
    reply = call(work, web, {"op": "health"})
    check(live is None or reply["live"] is live, "Unexpected stage")
    check(seed is None or seed == reply["seed"], "Seed mismatch")
    check(
        reply["latest"] > 0
        and reply["weekly"] > 0
        and reply["free"] > max(8 * 1024**3, (reply["bytes"] + reply["verseBytes"]) * 4),
        "Insufficient disk or backup",
    )
    return reply


def verify(work, web):
    h = health(work, web, True)
    root = "production"
    older = two_week_copies()
    print("Two-week copies available", older)
    for key in ["shared.sqlite", "weekly/shared.sqlite", "verses.sqlite", "weekly/verses.sqlite"] + [
        f"biweekly/{name}.sqlite" for name in older
    ]:
        obj = objects(work, root + "/" + key)
        check(
            obj.get("ServerSideEncryption") == "AES256"
            and obj.get("ChecksumSHA256")
            and obj["ContentLength"] > 0
            and not obj.get("VersionId"),
            "Missing encrypted backup",
        )
        print(
            "Verified encrypted backup", key.removeprefix(root + "/"), obj["LastModified"], obj["ContentLength"]
        )

    def count(table):
        return call(
            work, web, dict(op="query", module="membership", sql="SELECT COUNT(*) AS n FROM " + table, args=[])
        )["rows"][0]["n"]

    counts = {
        k: count(table)
        for k, table in [
            ("users", "users"),
            ("churches", "churches"),
            ("routes", "demoOwnedRoutes"),
            ("owners", "demoPublicOwners"),
        ]
    }
    counts["verseRows"] = call(
        work, web, dict(op="query", module="content", sql="SELECT COUNT(*) AS n FROM bibleVerseTexts", args=[])
    )["rows"][0]["n"]

    print(
        "Verified backups and directory",
        counts,
        {
            k: h[k]
            for k in [
                "live",
                "version",
                "bytes",
                "verseBytes",
                "free",
                "total",
                "latest",
                "weekly",
                "writes",
                "saved",
            ]
        },
        flush=True,
    )
    return h


def status(work, web):
    details = aws("cloudformation", "describe-stacks", "--stack-name", stack)["Stacks"][0]
    print("Directory stack", details["StackStatus"])
    if details["StackStatus"] not in ["CREATE_COMPLETE", "UPDATE_COMPLETE"]:
        items = aws("cloudformation", "list-stack-resources", "--stack-name", stack)["StackResourceSummaries"]
        print(
            "Pending resources",
            [
                (i["LogicalResourceId"], i["ResourceStatus"])
                for i in items
                if i["ResourceStatus"] != "CREATE_COMPLETE"
            ],
        )
        return
    root = prefix()
    keys = aws("s3api", "list-objects-v2", "--bucket", bucket).get("Contents", [])
    summary = {}
    for obj in keys:
        key = obj["Key"]
        kind = key.split("/")[-1]
        if kind not in [
            "shared.sqlite",
            "verses.sqlite",
            "trial.ready",
            "final.ready",
            "bundle.tgz",
            "verse-source.json",
            "active",
        ]:
            kind = "other"
        section = "test" if key.startswith(root + "/test/") else key.split("/")[0]
        if section not in ["test", "bootstrap", "production", "recovery"]:
            continue
        summary.setdefault(section, {}).setdefault(kind, []).append(obj["Size"])
    print("Private artifact sizes", summary, flush=True)
    try:
        h = health(work, web)
        print(
            "Directory worker",
            {
                k: h.get(k)
                for k in [
                    "live",
                    "version",
                    "versionedBackupWorker",
                    "bytes",
                    "verseBytes",
                    "free",
                    "total",
                    "writes",
                    "saved",
                    "clean",
                ]
            },
        )
    except RuntimeError:
        print("Directory has not confirmed readiness")
        return

    for scan in ("scheduledNotifications", "owned", "feedback", "individualEmails", "workflowSnoozed"):
        candidates = (
            "SELECT COUNT(*) AS n FROM demoChurchStorage s JOIN churches c ON c.id=s.churchId WHERE s.engine='sqlite2' "
            "AND c.archivedDate IS NULL AND (NOT EXISTS(SELECT 1 FROM demoOwnedRoutes i "
            "WHERE i.kind='inactive' AND i.routeKey=s.churchId) OR EXISTS(SELECT 1 FROM demoOwnedRoutes a "
            "WHERE a.kind='scan' AND a.routeKey=(s.churchId || '/' || ?) COLLATE BINARY))"
        )
        print(
            "Job candidates",
            scan,
            call(work, web, dict(op="query", module="membership", sql=candidates, args=[scan]))["rows"][0]["n"],
        )
    # Query completed jobs as well as invocation metrics. JobRunHelper handles
    # individual failures, so the enclosing Lambda can still return success.
    import re

    source = pathlib.Path("src/lambda/timer-handler.ts").read_text()
    jobs = sorted(set(re.findall(r'(?:runChurchJob|JobRunHelper\.run)\("([a-zA-Z]+)"', source)))
    check(len(jobs) >= 10, "Expected scheduled job names")
    query = (
        "SELECT jobName, COUNT(*) AS completed, SUM(status='failed') AS failures, "
        "MAX(durationMs) AS maxMs FROM jobRuns "
        "WHERE startedAt>=datetime('now','-30 minutes') AND jobName IN ("
        + ",".join("?" for _ in jobs)
        + ") GROUP BY jobName"
    )
    rows = call(work, web, dict(op="query", module="membership", sql=query, args=jobs))["rows"]
    for row in rows:
        if row["jobName"] in jobs:
            print(
                "Completed job",
                row["jobName"],
                int(row["completed"]),
                "failed",
                int(row["failures"]),
                "max ms",
                int(row["maxMs"] or 0),
            )
    latest = (
        "SELECT jobName, strftime('%Y-%m-%dT%H:%M',startedAt) AS started, status='success' AS ok "
        "FROM (SELECT jobName,startedAt,status,row_number() OVER(PARTITION BY jobName ORDER BY startedAt DESC) AS seq "
        "FROM jobRuns WHERE startedAt>=datetime('now','-25 hours') AND jobName IN ("
        + ",".join("?" for _ in jobs)
        + ")) WHERE seq=1"
    )
    rows = call(work, web, dict(op="query", module="membership", sql=latest, args=jobs))["rows"]
    for row in rows:
        if row["jobName"] in jobs:
            print("Last job", row["jobName"], row["started"], "success", bool(row["ok"]))


def drill(work, web):
    verify(work, web)
    root = "production"
    generations = set()
    slots = ["", "weekly/"]
    if len(two_week_copies()) == 2:
        slots.append("biweekly/")
    else:
        print("Skipping the two-week restore until both files have been rotated")
    for slot in slots:
        sources = {}
        for name in ["shared", "verses"]:
            key = root + "/" + slot + name + ".sqlite"
            obj = objects(work, key)
            sources[name] = {
                "size": obj["ContentLength"],
                "sha": obj["ChecksumSHA256"],
                "url": sign(key),
            }
        digests = tuple(s["sha"] for s in sources.values())
        if digests not in generations:
            invoke_restore(work, web, sources)
            generations.add(digests)
        else:
            print("Backup generation matches one already restored", slot or "current")
