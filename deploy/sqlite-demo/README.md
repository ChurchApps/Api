# Demo SQLite routing test

Run **Demo SQLite round trip** from the main branch in GitHub Actions. The workflow uses the
demo environment and the same staging AWS credentials as Deploy Demo. It provisions a
separate CloudFormation stack called `api-demo-sqlite-<run ID>-<attempt>` in us-east-2.
It does not edit the existing demo API or production stack. A short run incurs AWS charges.

The signed client calls GET and PUT on `/attendance/services` through a temporary HTTP API.
API Gateway verifies AWS IAM credentials. Lambda only recognizes the synthetic
`LAB00000001` fixture. It calls port 8080 on a private EC2 worker, with no forwarding of
caller credentials or fallback to MySQL. The worker runs the application's Attendance
ServiceRepo against a SQLite file on encrypted root EBS. The bundle replaces the ID generator
with a fixed test ID and blocks access to the normal MySQL pool. No church data, API
secrets, or database credentials are installed on the instance.

The worker has no public IP, SSH ingress or instance profile. A gateway endpoint provides
access to the Node 24 artifact in the demo deployment bucket. The instance verifies its
SHA-256 digest before installation. The run checks rejection of unsigned and unrelated
requests, writes and reads a synthetic service, reboots EC2, then verifies a changed boot ID
and the same stored record. This tests the network and persistence path. Real church
selection, login, live traffic, backups and failover are outside this test.

The cleanup step requests stack deletion even on test failure and removes the uploaded
artifact. Stack deletion includes the encrypted disk. Lambda network interfaces can take
several minutes to release. An instance timer requests shutdown after 45 minutes as a
backstop. If a job is forcibly cancelled, check the run-specific stack in CloudFormation
and remove that stack and any matching `sqlite-demo/<stack>.tgz` object in the demo
deployment bucket. Do not delete the main `api-demo` stack.

Local checks on Linux with Node 24 and the Api dependencies installed

```sh
node deploy/sqlite-demo/test-worker.mjs
node --test deploy/sqlite-demo/router.test.cjs
```

The workflow renders the inline router from router.cjs before validating the template.
Use the workflow to create the stack. The template alone contains a code placeholder.
