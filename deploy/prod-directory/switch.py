"""Fence writers while updating the CloudFormation-owned Lambda environments."""

import hashlib, json, os, pathlib, secrets, signal, time, zipfile
from run import aws, check, parallel, config, concurrency, names, modules, invoke
from storage import auth, seed, verify, export_verses, drill

stack = "api-Prod"
flag = "PROD_DIRECTORY_SQLITE"


def validate_code(work, configs):
    web = configs["api-Prod-web"]
    check(all(c["CodeSha256"] == web["CodeSha256"] for c in configs.values()), "Unexpected API code mismatch")
    deployment = aws(
        "cloudformation",
        "describe-stack-resource",
        "--stack-name",
        stack,
        "--logical-resource-id",
        "ServerlessDeploymentBucket",
    )["StackResourceDetail"]["PhysicalResourceId"]
    values = aws("cloudformation", "describe-stacks", "--stack-name", stack)["Stacks"][0]["Parameters"]
    code = next(p["ParameterValue"] for p in values if p["ParameterKey"] == "CodeS3Key")
    path = work / "release.zip"
    aws("s3api", "get-object", "--bucket", deployment, "--key", code, str(path))
    import base64

    check(
        base64.b64encode(hashlib.sha256(path.read_bytes()).digest()).decode() == web["CodeSha256"],
        "Unexpected API package",
    )
    with zipfile.ZipFile(path) as z:
        for suffix, marker in [
            ("demo/productionChurchStorage.js", flag),
            ("demo/DemoDirectoryPool.js", "api-Prod-directory/v1"),
            ("repositories/TaskRepo.js", "assignmentLocks"),
        ]:
            check(
                any(n.endswith(suffix) and marker.encode() in z.read(n) for n in z.namelist()),
                "Missing directory runtime support: " + suffix,
            )
    return deployment, code


def render(template):
    affected = set()
    keys = {m.upper() + "_CONNECTION_STRING" for m in modules}
    remove = set()
    for logical, resource in template["Resources"].items():
        if resource["Type"] != "AWS::Lambda::Function":
            continue
        env = resource["Properties"]["Environment"]["Variables"]
        check(
            flag not in env and keys == {k for k in env if k.endswith("_CONNECTION_STRING")},
            "Not the expected MySQL configuration",
        )
        for k in keys:
            remove.add(env.pop(k)["Ref"])
        env[flag] = "1"
        affected.add(logical)
    check(len(affected) == len(names) and len(remove) == len(keys), "Unexpected Lambda inventory")
    for k in remove:
        check(k.startswith("Ssm") and k.endswith("ConnectionString"), "Unexpected parameter")
        template["Parameters"].pop(k)
        template.get("Metadata", {}).get("SsmParameters", {}).pop(k, None)
    return affected


def validate_changes(resources, affected):
    # Match deploy.mjs. A Lambda updated in place keeps its ARN, as does
    # an Events rule whose only dependency is such an ARN.
    stable = set()
    pending = []
    for item in resources:
        name = item["LogicalResourceId"]
        if name not in affected:
            pending.append(item)
            continue
        check(
            item["Action"] == "Modify"
            and item["Replacement"] == "False"
            and item["ResourceType"] == "AWS::Lambda::Function"
            and item["Details"]
            and all(d["Target"].get("Name") == "Environment" for d in item["Details"]),
            "Unexpected function change: " + name,
        )
        stable.add(name + ".Arn")
    check(stable == {n + ".Arn" for n in affected}, "Missing function environment update")

    def indirect(item):
        return (
            item["Action"] == "Modify"
            and (
                item["Replacement"] == "False"
                or (item["ResourceType"] == "AWS::Lambda::Permission" and item["Replacement"] == "Conditional")
            )
            and item.get("Details")
            and all(
                d.get("ChangeSource") == "ResourceAttribute"
                and d.get("Evaluation") == "Dynamic"
                and d.get("CausingEntity") in stable
                for d in item["Details"]
            )
        )

    for item in pending:
        if item["ResourceType"] == "AWS::Events::Rule" and indirect(item):
            stable.add(item["LogicalResourceId"] + ".Arn")
    unexpected = [item for item in pending if not indirect(item)]
    for item in unexpected:
        print(
            "Unexpected preview",
            item["LogicalResourceId"],
            [
                (d.get("Target", {}).get("Name"), d.get("ChangeSource"), d.get("Evaluation"))
                for d in item.get("Details", [])
            ],
        )
    check(not unexpected, "Unexpected resources in change set")
    print(
        "Configuration plan:", len(affected), "environment updates and", len(pending), "stable ARN references"
    )


def changes(work, configs):
    deployment, code = validate_code(work, configs)
    # Read the deployer's original UTF-8 JSON. GetTemplate may re-encode
    # non-ASCII characters inside GatewayResponse response templates.
    releases = aws("s3api", "list-objects-v2", "--bucket", deployment, "--prefix", "cfn/api/Prod/releases/")
    key = max(r["Key"] for r in releases["Contents"] if r["Key"].endswith("/release.json"))
    release_path = work / "release.json"
    aws("s3api", "get-object", "--bucket", deployment, "--key", key, str(release_path))
    release = json.loads(release_path.read_text())
    check(
        release["params"]["Stage"] == "Prod" and release["params"]["CodeS3Key"] == code,
        "The recorded release is not current",
    )
    template = release["template"]
    affected = render(template)
    change = "directory-" + secrets.token_hex(12)
    path = work / "template.json"
    path.write_text(json.dumps(template, ensure_ascii=False, separators=(",", ":")))
    key = "cfn/api/Prod/templates/" + hashlib.sha256(path.read_bytes()).hexdigest() + ".json"
    aws(
        "s3api",
        "put-object",
        "--bucket",
        deployment,
        "--key",
        key,
        "--body",
        str(path),
        "--content-type",
        "application/json",
    )
    params = work / "old.json"
    params.write_text(json.dumps([dict(ParameterKey=k, UsePreviousValue=True) for k in template["Parameters"]]))
    aws(
        "cloudformation",
        "create-change-set",
        "--stack-name",
        stack,
        "--change-set-name",
        change,
        "--change-set-type",
        "UPDATE",
        "--template-url",
        "https://" + deployment + ".s3.us-east-2.amazonaws.com/" + key,
        "--parameters",
        "file://" + str(params),
        "--capabilities",
        "CAPABILITY_IAM",
        "CAPABILITY_NAMED_IAM",
    )
    try:
        aws(
            "cloudformation",
            "wait",
            "change-set-create-complete",
            "--stack-name",
            stack,
            "--change-set-name",
            change,
        )
        result = aws(
            "cloudformation", "describe-change-set", "--stack-name", stack, "--change-set-name", change
        )
        resources = [c["ResourceChange"] for c in result["Changes"]]
        check(not result.get("NextToken"), "Incomplete preview")
        validate_changes(resources, affected)
    except BaseException:
        discard(change)
        raise
    return change


def discard(change):
    aws("cloudformation", "delete-change-set", "--stack-name", stack, "--change-set-name", change)


def block(name):
    aws("lambda", "put-function-concurrency", "--function-name", name, "--reserved-concurrent-executions", "0")
    check(concurrency(name) == 0, "Failed to pause " + name)


def resume(name):
    for _ in range(4):
        try:
            limit = concurrency(name)
            if limit == 0:
                aws("lambda", "delete-function-concurrency", "--function-name", name)
            if limit is None or concurrency(name) is None:
                return
        except RuntimeError:
            time.sleep(2)
    raise RuntimeError("Failed to restore concurrency " + name)


def state(snapshot):
    live = dict(zip(names, parallel(config, names)))
    modes = set()
    for name, old in snapshot.items():
        actual = live[name]
        check(actual["CodeSha256"] == old["CodeSha256"], "Concurrent deployment")
        mysql = old["Environment"]["Variables"]
        sqlite = {**{k: v for k, v in mysql.items() if not k.endswith("_CONNECTION_STRING")}, flag: "1"}
        env = actual["Environment"]["Variables"]
        check(env in [mysql, sqlite], "Unexpected environment")
        modes.add("sqlite" if env == sqlite else "mysql")
    check(len(modes) == 1, "Partial switch, keep writers paused")
    return modes.pop()


def settle(snapshot):
    for _ in range(150):
        status = aws("cloudformation", "describe-stacks", "--stack-name", stack)["Stacks"][0]["StackStatus"]
        if status in ["UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"]:
            return state(snapshot)
        check(status.endswith("_IN_PROGRESS"), "Unexpected CloudFormation state, keep writers paused")
        time.sleep(4)
    raise RuntimeError("Timed out waiting for consistent stack")


def promote(work, configs, plan):
    check(
        all(
            c["Environment"]["Variables"].get(k) == configs["api-Prod-web"]["Environment"]["Variables"].get(k)
            for c in configs.values()
            for k in [m.upper() + "_CONNECTION_STRING" for m in modules]
        ),
        "Handler databases differ",
    )
    check(all(x is None for x in parallel(concurrency, names)), "A concurrency limit is already present")
    web = configs["api-Prod-web"]
    check(
        all(
            c["Timeout"] <= (900 if "-timer" in n else 300)
            for n, c in configs.items()
            if n != "api-Prod-migrate"
        ),
        "Handler duration changed",
    )
    check(
        all(
            c["Environment"]["Variables"].get("CHURCH_STORE_REGISTRATIONS") == "1"
            for n, c in configs.items()
            if n not in ["api-Prod-mcpAuthorizer", "api-Prod-migrate"]
        ),
        "Routing disabled",
    )
    if plan:
        discard(changes(work, configs))
        return
    staged = verify(work, web, False)
    check(
        staged.get("versionedBackupWorker") == 2 and staged.get("version") == 8,
        "Update the staged worker before switching",
    )
    invoke(work, "probe", web, {"auth": auth(web)})
    drill(work, web)
    export_verses(work, web, frozen=False)
    change = changes(work, configs)
    paused = False
    executed = False

    def cancel(*args):
        raise InterruptedError("Cutover cancelled")

    signal.signal(signal.SIGTERM, cancel)
    try:
        timers = [n for n in names if "-timer" in n or n.endswith("-migrate")]
        remaining = [n for n in names if n not in timers]
        paused = True
        parallel(block, timers)
        print("Background triggers paused. Web and socket traffic still open.", flush=True)
        time.sleep(max(configs[n]["Timeout"] for n in timers if "-timer" in n) + 5)
        check(state(configs) == "mysql", "Directory changed")
        parallel(block, remaining)
        print("API paused. Draining outstanding requests.", flush=True)
        time.sleep(max(configs[n]["Timeout"] for n in remaining) + 5)
        check(all(x == 0 for x in parallel(concurrency, names)), "Lost concurrency fence")
        verses = export_verses(work, web, frozen=True)
        seed(work, web, True, verses)
        check(
            all(x == 0 for x in parallel(concurrency, names)) and state(configs) == "mysql",
            "Configuration changed during transfer",
        )
        executed = True
        aws("cloudformation", "execute-change-set", "--stack-name", stack, "--change-set-name", change)
        aws("cloudformation", "wait", "stack-update-complete", "--stack-name", stack)
        check(settle(configs) == "sqlite", "CloudFormation rolled back")
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        if paused:
            # Until the change set is executed the production backend cannot
            # have changed, even if the export or a status read failed.
            mode = settle(configs) if executed else "mysql"
            parallel(resume, names)
            print("Resumed all nine handlers on", mode, flush=True)
        if not executed:
            discard(change)
    verify(work, web, True)
