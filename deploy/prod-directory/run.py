"""Production directory operations. No database credentials in the build or logs."""

import concurrent.futures, hashlib, json, os, pathlib, secrets, subprocess, tempfile, time, zipfile

os.umask(0o077)


def check(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def aws(*args):
    p = subprocess.run(
        ["aws", *args, "--output", "json", "--no-cli-pager"],
        capture_output=True,
        text=True,
        env={**os.environ, "AWS_MAX_ATTEMPTS": "1"} if args[:2] == ("lambda", "invoke") else None,
    )
    if p.returncode:
        import re

        code = re.search(r"An error occurred \(([a-zA-Z0-9]+)\)", p.stderr)
        raise RuntimeError("AWS " + args[0] + " " + args[1] + " failed " + (code[1] if code else ""))
    return json.loads(p.stdout.strip() or "{}")


def parallel(fn, items):
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        return list(pool.map(fn, items))


account = "428019619026"
role = f"arn:aws:iam::{account}:role/ChurchAppsRole"
names = sorted(
    "api-Prod-" + k
    for k in [
        "web",
        "socket",
        "mcpAuthorizer",
        "migrate",
        "timer15Min",
        "timerMidnight",
        "timerScheduledTasks",
        "timerWebhooks",
        "sesFeedback",
    ]
)
modules = "membership attendance doing giving content messaging commons reporting".split()


def config(name):
    cfg = aws("lambda", "get-function-configuration", "--function-name", name)
    env = cfg["Environment"]["Variables"]
    check(
        env.get("ENVIRONMENT") == "Prod"
        and env.get("STAGE") == "Prod"
        and cfg["LastUpdateStatus"] == "Successful",
        "Stage or update status changed",
    )
    return cfg


def concurrency(name):
    return aws("lambda", "get-function-concurrency", "--function-name", name).get(
        "ReservedConcurrentExecutions"
    )


def inventory():
    actual = aws(
        "cloudformation",
        "list-stack-resources",
        "--stack-name",
        "api-Prod",
        "--query",
        "StackResourceSummaries[?ResourceType=='AWS::Lambda::Function'].PhysicalResourceId",
    )
    check(sorted(actual) == names, "Unexpected API function inventory")
    configs = dict(zip(names, parallel(config, names)))
    limits = parallel(concurrency, names)
    for (name, c), limit in zip(configs.items(), limits):
        env = c["Environment"]["Variables"]
        print(
            name,
            "timeout",
            c["Timeout"],
            "reserved",
            limit,
            "state",
            c["State"],
            "connections",
            sum(k.endswith("_CONNECTION_STRING") for k in env),
            "directory",
            env.get("PROD_DIRECTORY_SQLITE") == "1",
            flush=True,
        )
    web = configs["api-Prod-web"]
    vpc = web["VpcConfig"]
    check(
        web["Role"] == role
        and vpc["SubnetIds"] == ["subnet-01a6b61d749d10c46"]
        and vpc["SecurityGroupIds"] == ["sg-052314a1eec2f2567"],
        "Unexpected production network",
    )
    return configs


def invoke(work, source, web, extra=None):
    nonce = secrets.token_hex(16)
    fn = "directory-transfer-" + nonce
    env = web["Environment"]["Variables"]
    urls = {} if source in ["probe", "restore"] else {k: env[k.upper() + "_CONNECTION_STRING"] for k in modules}
    payload = {"nonce": nonce, "urls": urls, **(extra or {})}
    body = json.dumps(payload, separators=(",", ":"))
    digest = hashlib.sha256(body.encode()).hexdigest()
    (work / "event").write_text(json.dumps(body))
    with zipfile.ZipFile(work / "bundle.zip", "w", zipfile.ZIP_DEFLATED) as f:
        f.write(pathlib.Path(os.environ["RUNNER_TEMP"]) / (source + ".cjs"), "index.js")
    aws(
        "lambda",
        "create-function",
        "--function-name",
        fn,
        "--role",
        role,
        "--runtime",
        "nodejs24.x",
        "--handler",
        "index.handler",
        "--timeout",
        "900",
        "--memory-size",
        "6144",
        "--ephemeral-storage",
        "Size=10240",
        "--zip-file",
        "fileb://" + str(work / "bundle.zip"),
        "--vpc-config",
        json.dumps({k: web["VpcConfig"][k] for k in ["SecurityGroupIds", "SubnetIds"]}),
        "--environment",
        f"Variables={{CHALLENGE={digest},EXPIRES={int(time.time()*1000)+300000}}}",
        "--publish",
    )
    try:
        aws("lambda", "wait", "function-active-v2", "--function-name", fn)
        result = aws(
            "lambda",
            "invoke",
            "--function-name",
            fn,
            "--qualifier",
            "1",
            "--cli-read-timeout",
            "930",
            "--payload",
            "fileb://" + str(work / "event"),
            str(work / "out"),
        )
        check(result.get("StatusCode") == 200 and "FunctionError" not in result, "Transfer invocation failed")
        answer = json.loads((work / "out").read_text())
        print(json.dumps(answer), flush=True)
        check(answer.get("ok") is True, "Directory check failed")
        return answer
    finally:
        aws("lambda", "delete-function", "--function-name", fn)
        (work / "event").unlink()


def main():
    check(
        all(
            os.environ.get(k) == v
            for k, v in {
                "GITHUB_ACTIONS": "true",
                "GITHUB_REPOSITORY": "ChurchApps/Api",
                "GITHUB_REF": "refs/heads/main",
                "AWS_REGION": "us-east-2",
            }.items()
        ),
        "Requires main workflow",
    )
    check(aws("sts", "get-caller-identity")["Account"] == account, "Unexpected account")
    with tempfile.TemporaryDirectory(dir=os.environ["RUNNER_TEMP"]) as root:
        configs = inventory()
        op = os.environ["OPERATION"]
        if op == "backup-policy":
            from storage import backup_policy

            return backup_policy()
        if op == "metrics":
            from metrics import report

            return report()
        from storage import stage, verify

        web = configs["api-Prod-web"]
        if op == "restore":
            from storage import drill

            return drill(pathlib.Path(root), web)
        if op == "status":
            from storage import status

            return status(pathlib.Path(root), web)
        if op == "verify":
            return verify(
                pathlib.Path(root), web, web["Environment"]["Variables"].get("PROD_DIRECTORY_SQLITE") == "1"
            )
        check(
            all(
                "PROD_DIRECTORY_SQLITE" not in c["Environment"]["Variables"]
                and c["Environment"]["Variables"]["JWT_SECRET"] == web["Environment"]["Variables"]["JWT_SECRET"]
                for c in configs.values()
            ),
            "Not on shared MySQL or signing configuration differs",
        )
        if op == "refresh":
            from storage import refresh

            return refresh(pathlib.Path(root), web)
        if op == "probe":
            from storage import auth

            return invoke(pathlib.Path(root), "probe", web, {"auth": auth(web)})
        if op in ("plan", "activate"):
            from switch import promote

            return promote(pathlib.Path(root), configs, op == "plan")
        if op == "stage":
            return stage(pathlib.Path(root), web)
        check(op in ["inventory", "rehearse", "verses"], "Unknown operation")
        invoke(
            pathlib.Path(root),
            "inventory" if op == "inventory" else "export",
            configs["api-Prod-web"],
            {"verses": op == "verses"},
        )


if __name__ == "__main__":
    main()
