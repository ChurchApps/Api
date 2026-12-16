"""Pre-provision the isolated worker and test the read-only export before cutover."""

import hashlib, hmac, json, os, pathlib, secrets, shutil, subprocess, tarfile, textwrap, time
from run import aws, check, invoke, account

base = pathlib.Path("deploy/prod-directory")
stack = "api-prod-directory"
bucket = f"{stack}-{account}-us-east-2"
relay = "api-Prod-directory"
files = [
    "package.json",
    "src/shared/infrastructure/demo/sqliteSql.ts",
    *["deploy/demo-directory/" + s + ".mjs" for s in ["worker", "service", "gateway", "gateway-host"]],
    *["tools/shared-trial/" + s + ".mjs" for s in ["language", "schema", "reader"]],
    "tools/shared-trial/directory-v1.json",
    "tools/shared-trial/tenants-v1.json",
]


def auth(web):
    secret = web["Environment"]["Variables"]["JWT_SECRET"]
    check(len(secret) > 10, "Missing production relay secret")
    return hmac.digest(secret.encode(), b"api-Prod-directory/v1", "sha256").hex()


def call(work, web, request):
    body = json.dumps({"input": request, "until": int(time.time() * 1000) + 25000}, separators=(",", ":"))
    req = work / "probe"
    req.write_text(
        json.dumps({"body": body, "mac": hmac.digest(auth(web).encode(), body.encode(), "sha256").hex()})
    )
    reply = work / "probe-result"
    result = aws("lambda", "invoke", "--function-name", relay, "--payload", "fileb://" + str(req), str(reply))
    check("FunctionError" not in result, "Directory relay request failed")
    data = json.loads(reply.read_text())
    check(data.get("ok") is True, "Directory reply failed")
    return data


def put(path, key):
    aws(
        "s3api",
        "put-object",
        "--bucket",
        bucket,
        "--key",
        key,
        "--if-none-match",
        "*",
        "--server-side-encryption",
        "AES256",
        "--body",
        str(path),
    )


def delete(key):
    aws("s3api", "delete-object", "--bucket", bucket, "--key", key)


def sign(op, key):
    return subprocess.check_output(["node", str(base / "sign.mjs"), op, key], text=True)


def objects(work, key):
    return aws("s3api", "head-object", "--bucket", bucket, "--key", key, "--checksum-mode", "ENABLED")


def network():
    vpc = aws(
        "cloudformation",
        "describe-stack-resource",
        "--stack-name",
        "api-prod-church-storage",
        "--logical-resource-id",
        "Network",
    )["StackResourceDetail"]["PhysicalResourceId"]
    detail = aws("ec2", "describe-vpcs", "--vpc-ids", vpc)["Vpcs"][0]
    check(detail["CidrBlock"] == "10.95.0.0/24" and detail["OwnerId"] == account, "Unexpected network")
    subnet = aws("ec2", "describe-subnets", "--filters", "Name=vpc-id,Values=" + vpc)["Subnets"]
    check(len(subnet) == 1 and subnet[0]["CidrBlock"] == "10.95.0.0/25", "Unexpected subnet layout")
    return vpc, subnet[0]["AvailabilityZone"]


def render():
    bridge = (
        pathlib.Path("deploy/church-store/bridge.cjs")
        .read_text()
        .split("exports.handler =")[0]
        .replace("worker.demo.internal", "worker.prod.internal")
    )
    bridge += (base / "relay.cjs").read_text()
    template = (base / "stack.yml").read_text()
    for marker, body in [("INSTALL", (base / "install.sh").read_text()), ("BRIDGE", bridge)]:
        template = template.replace("          #" + marker, textwrap.indent(body, "          "))
    return template


def build(work):
    subprocess.run(
        ["bash", str((pathlib.Path("deploy/church-store/prod/certificates.sh")).absolute())],
        cwd=work,
        check=True,
    )
    artifact = work / "bundle.tgz"
    with tarfile.open(artifact, "w:gz") as bundle:
        for name in files:
            bundle.add(name)
        for name in ["server.pem", "server.key", "client.pem"]:
            bundle.add(work / name, arcname=name)
        bundle.add(pathlib.Path(shutil.which("node")).resolve(), arcname="node")
    return artifact


def stage(work, web):
    vpc, zone = network()
    token = secrets.token_hex(16)
    artifact = build(work)
    template = work / "stack.yml"
    template.write_text(render())
    aws("cloudformation", "validate-template", "--template-body", "file://" + str(template))
    credentials = {
        k: (work / v).read_text()
        for k, v in [("server", "server.pem"), ("client", "client.pem"), ("key", "client.key")]
    }
    image = aws(
        "ssm",
        "get-parameter",
        "--name",
        "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64",
    )["Parameter"]["Value"]
    values = {
        "Network": vpc,
        "Zone": zone,
        "Image": image,
        "Token": token,
        "Digest": hashlib.sha256(artifact.read_bytes()).hexdigest(),
        "Credentials": json.dumps(credentials),
        "Auth": auth(web),
    }
    params = work / "params"
    params.write_text(json.dumps([dict(ParameterKey=k, ParameterValue=v) for k, v in values.items()]))
    aws(
        "cloudformation",
        "create-stack",
        "--stack-name",
        stack,
        "--template-body",
        "file://" + str(template),
        "--parameters",
        "file://" + str(params),
        "--capabilities",
        "CAPABILITY_IAM",
        "--timeout-in-minutes",
        "15",
        "--enable-termination-protection",
    )
    try:
        aws("cloudformation", "wait", "stack-create-complete", "--stack-name", stack)
    except RuntimeError:
        for r in aws("cloudformation", "describe-stack-events", "--stack-name", stack)["StackEvents"]:
            if r["ResourceStatus"] == "CREATE_FAILED":
                print("Stack creation failed", r["LogicalResourceId"], r.get("ResourceStatusReason", "")[:200])
        raise
    key = "bootstrap/" + token + "/bundle.tgz"
    put(artifact, key)
    prepare(work, web)
    delete(key)


def prepare(work, web):
    root = prefix()
    signed = {"snapshot": sign("put", root + "/verses.sqlite"), "baseline": sign("put", "recovery/verses.json")}
    verses = invoke(work, "export", web, {"save": signed, "verses": True})
    manifest = work / "verses.json"
    manifest.write_text(json.dumps(verses))
    put(manifest, "recovery/verse-source.json")
    seed(work, web, False, verses)


def export_verses(work, web, *, frozen):
    # Verse text is populated by ordinary requests. Rebuild it with the
    # same writer fence as the main file, including its recovery metadata.
    root = prefix()
    tmp = root + "/" + secrets.token_hex(16)
    copies = [
        (tmp + ".sqlite", root + "/verses.sqlite"),
        (tmp + ".json", "recovery/verses.json"),
        (tmp + "-source.json", "recovery/verse-source.json"),
    ]
    if not frozen:
        copies = [(source, source + ".test") for source, _ in copies]
    signed = {"snapshot": sign("put", copies[0][0]), "baseline": sign("put", copies[1][0])}
    verses = invoke(work, "export", web, {"save": signed, "verses": True})
    check(verses["total"] == verses["verseDigest"]["count"] and verses["total"] > 0, "Verse count")
    invoke(work, "export", web, {"checkVerses": verses["verseDigest"]})
    manifest = work / "verse-source.json"
    manifest.write_text(json.dumps(verses))
    put(manifest, copies[2][0])
    for source, destination in copies:
        info = objects(work, source)
        if source.endswith(".sqlite"):
            check(info["ContentLength"] == verses["bytes"], "Verse export size")
        aws(
            "s3api",
            "copy-object",
            "--bucket",
            bucket,
            "--key",
            destination,
            "--copy-source",
            bucket + "/" + source,
            "--copy-source-if-match",
            info["ETag"],
            "--server-side-encryption",
            "AES256",
        )
        stored = objects(work, destination)
        check(
            stored["ContentLength"] == info["ContentLength"] > 0
            and stored["ETag"] == info["ETag"]
            and stored["ServerSideEncryption"] == "AES256",
            "Verse recovery object mismatch",
        )
    for source, destination in copies:
        delete(source)
        if not frozen:
            delete(destination)
    return verses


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


def verify(work, web, live, answer=None):
    h = health(work, web, live, answer and answer["sha256"])
    root = "production" if live else prefix() + "/test"
    checks = []
    for key in ["shared.sqlite", "weekly/shared.sqlite", "verses.sqlite", "weekly/verses.sqlite"]:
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
        checks.append(obj["ChecksumSHA256"])
    if answer:
        check(checks[0] == checks[1] and checks[2] == checks[3], "Initial backup generations differ")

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
    if answer:
        check(all(answer[k] == v for k, v in counts.items()), "Shared directory counts changed")
    print(
        "Verified both backups and directory",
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


def seed(work, web, live, verses):
    root = prefix()
    if live:
        health(work, web, False)
    name = secrets.token_hex(16)
    key = root + "/" + name + ".sqlite"
    baseline = ("recovery/" + name if live else root + "/" + name) + ".json"
    signed = {"baseline": sign("put", baseline), "snapshot": sign("put", key)}
    answer = invoke(work, "export", web, {"save": signed, "frozen": live})
    check(
        answer["bytes"] < 3 * 1024**3 and objects(work, key)["ContentLength"] == answer["bytes"],
        "Snapshot size out of bounds",
    )
    if live:
        check(answer["reverseTables"] > 30, "Missing reverse verification")
    answer["verseRows"] = verses["total"]
    ready = work / "ready"
    ready.write_text(name + " " + answer["sha256"] + " " + verses["sha256"] + "\n")
    marker = root + ("/final.ready" if live else "/trial.ready")
    put(ready, marker)
    for _ in range(125):
        try:
            health(work, web, live, answer["sha256"])
            break
        except RuntimeError:
            time.sleep(4)
    verify(work, web, live, answer)
    if live:
        put(ready, "recovery/active")
        delete(root + "/verses.sqlite")
    else:
        delete(baseline)
    delete(key)
    delete(marker)
    return answer


def status(work, web):
    details = aws("cloudformation", "describe-stacks", "--stack-name", stack)["Stacks"][0]
    print("Directory stack", details["StackStatus"])
    if details["StackStatus"] != "CREATE_COMPLETE":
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


def refresh(work, web):
    health(work, web, False)
    subprocess.run(["bash", str(base / "refresh.sh")], check=True)
    for _ in range(48):
        try:
            h = health(work, web, False)
            if h.get("versionedBackupWorker") == 2:
                verify(work, web, False)
                return
        except RuntimeError:
            pass
        time.sleep(5)
    raise RuntimeError("No refreshed worker health")


def drill(work, web):
    live = web["Environment"]["Variables"].get("PROD_DIRECTORY_SQLITE") == "1"
    verify(work, web, live)
    root = "production" if live else prefix() + "/test"
    generations = set()
    for slot in ["", "weekly/"]:
        sources = {}
        for name in ["shared", "verses"]:
            key = root + "/" + slot + name + ".sqlite"
            obj = objects(work, key)
            sources[name] = {
                "size": obj["ContentLength"],
                "sha": obj["ChecksumSHA256"],
                "url": sign("get", key),
            }
        digests = tuple(s["sha"] for s in sources.values())
        if digests not in generations:
            invoke(work, "restore", web, sources)
            generations.add(digests)
        else:
            print("Both backup generations have identical SHA-256 checksums")
