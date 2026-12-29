# Demo SQLite routing test

This test last ran in December 2026. Its workflow, **Demo SQLite round trip**, has been removed.
The rest of this page describes how it worked and what it measured.

The workflow used the
demo environment and the same staging AWS credentials as Deploy Demo. It provisions a
separate CloudFormation stack called `api-demo-sqlite-<run ID>-<attempt>` in us-east-2.
It does not edit the existing demo API or production stack. A short run incurs AWS charges.

The signed client calls GET and PUT on `/attendance/services` through a temporary HTTP API.
API Gateway verifies AWS IAM credentials. Lambda only recognizes the synthetic
`LAB00000001` fixture. It calls port 8080 on a private EC2 worker, with no forwarding of
caller credentials or fallback to MySQL. The worker runs the application's Attendance
ServiceRepo against a SQLite file on encrypted root EBS. The bundle replaces the ID generator
with a fixed test ID and blocks access to the normal application pool. No church data, API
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
The template alone contains a code placeholder.

## Comparing database access paths

The same temporary host also runs fixed synthetic SQLite workloads for identity lookup, church selection, people search, check-in writes, giving totals and lesson assembly. An IAM-only driver in the same region measures 1, 8 and 20 concurrent clients after warming each path. It compares every result against one reference. There is no public benchmark route. The driver can only invoke the private probe and the benchmark accepts no SQL.

* **relay** times one Lambda invocation per query, including transport through the VPC to EC2.
* **direct** times the VPC Lambda making the queries over private HTTP to EC2.
* **local** times a single request to the same EC2 process, which executes all queries in process.
* **outer95** includes the extra driver hop for direct and local. p50 and p95 are in milliseconds.

This measures the cost of database round trips using synthetic rows. It excludes real user authentication, TLS negotiation, third-party services and Internet traffic. Never expose the worker as a public API or use this HTTP test path for tenant data.

## December 16, 2026 results

The [isolated demo run](https://github.com/ChurchApps/Api/actions/runs/49881781132) validated
matching results and persistence through reboot, then removed the stack. Each cell below
is the median and p95 in milliseconds after one warmup per client. The relay measurement
includes the SDK invocation per query. The two worker measurements start inside the VPC
Lambda. The final column includes the test driver invoking that Lambda once, so it better
illustrates the cost of grouping queries behind the existing private relay.

| Clients | Workload | Queries | Samples per path | Relay | Private HTTP | Grouped | Grouped with driver p95 |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | login | 3 | 20 | 59.3 / 100.1 | 4.7 / 5.2 | 2.3 / 3.0 | 22.6 |
| 1 | selectChurch | 2 | 20 | 30.4 / 51.2 | 3.9 / 10.4 | 1.9 / 2.1 | 24.0 |
| 1 | people | 1 | 20 | 15.2 / 22.1 | 1.9 / 2.3 | 1.9 / 2.1 | 23.3 |
| 1 | checkin | 2 | 20 | 35.3 / 40.0 | 5.5 / 6.1 | 4.0 / 4.2 | 22.4 |
| 1 | giving | 2 | 20 | 33.6 / 41.7 | 4.6 / 5.5 | 2.9 / 4.5 | 30.1 |
| 1 | lesson | 8 | 20 | 135.6 / 161.2 | 15.5 / 89.7 | 3.3 / 3.7 | 26.0 |
| 8 | login | 3 | 24 | 67.5 / 507.8 | 20.5 / 40.8 | 1.8 / 4.7 | 45.9 |
| 8 | selectChurch | 2 | 24 | 34.7 / 55.0 | 3.5 / 48.7 | 1.9 / 2.4 | 19.5 |
| 8 | people | 1 | 24 | 16.3 / 26.0 | 2.0 / 3.2 | 1.9 / 4.6 | 22.4 |
| 8 | checkin | 2 | 24 | 37.3 / 59.0 | 9.1 / 15.9 | 6.5 / 14.0 | 30.2 |
| 8 | giving | 2 | 24 | 39.4 / 64.2 | 6.6 / 10.2 | 3.5 / 9.0 | 22.4 |
| 8 | lesson | 8 | 24 | 154.1 / 177.3 | 22.1 / 41.5 | 4.4 / 8.4 | 27.5 |
| 20 | login | 3 | 20 | 79.6 / 93.3 | 5.5 / 460.6 | 2.5 / 16.5 | 31.1 |
| 20 | selectChurch | 2 | 20 | 37.5 / 74.4 | 3.9 / 17.8 | 1.8 / 2.5 | 32.5 |
| 20 | people | 1 | 20 | 17.5 / 28.7 | 2.0 / 2.5 | 2.0 / 2.3 | 41.5 |
| 20 | checkin | 2 | 20 | 48.9 / 67.6 | 23.4 / 42.2 | 20.6 / 37.6 | 59.2 |
| 20 | giving | 2 | 20 | 39.3 / 50.8 | 22.6 / 23.9 | 12.5 / 20.9 | 38.5 |
| 20 | lesson | 8 | 20 | 250.3 / 280.4 | 35.9 / 38.1 | 13.9 / 22.0 | 58.3 |

The largest observed gain came from combining the eight lesson queries. At 20 clients
the p95 fell from 280 ms to 58 ms including the driver. The single people query took
29 ms versus 42 ms on that comparison. Group only related work within a single authorized
database scope. The hosted login crosses directory and tenant boundaries and includes
password verification, which this test omits.

Keep the public API Gateway and Lambda handlers. The small number of samples makes tail
estimates sensitive to outliers, including a 461 ms p95 on the private HTTP login path.
A public ingress change would need a separate test exercising real middleware, TLS,
authorization, private worker isolation, peak load, failure recovery and rollback.
