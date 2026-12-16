# ChurchApps API shared SQLite trial
15 December 2026 · API e6c0f288 · Localhost and isolated demo tests

**Keep the production directory and authentication data on MySQL.** A single SQLite writer performed well on the demo disk. The tests exposed differences in how names compare and dependencies on MySQL during sign-in and tenant provisioning. A single shared file also concentrates the availability risk for every church.

## Scope

The [production inventory](https://github.com/ChurchApps/Api/actions/runs/49671923832) recorded 13,962 active and 495 archived church assignments on SQLite. All 14,457 had both current and weekly backup objects. The inventory confirmed object presence and size. It did not restore every object. The retired doing.notes table still contains 13 rows across four churches in MySQL. The production volume grew from 64 GiB to 128 GiB during the rollout.

The trial copied shared tables from separate read-only MySQL snapshots and verified counts and SHA-256 digests. Localhost supplied 11,419 rows across 50 tables. Demo supplied 9,451 rows across 54 tables. Reporting used an existing source in demo. The restored SQLite database ran in an isolated API process with the source connection settings removed. Neither live environment switched shared storage. The two test churches used the real worker with a 134-table tenant layout and synthetic records. Demo's real tenant files stayed outside the trial.

Checks covered church creation, membership, lookup, login, person selection, verification and authentication races, permissions data, access logs, job history, messaging, content, Commons, rollback and tenant isolation. Recovery checks included interrupted transactions, a blocked second writer, concurrent reads, an online backup and resumed writes.

## Load results

Each engine handled the same 16,000 operations across four scenarios on 15,000 synthetic church records. Every completed comparison below recorded zero errors. All 3,600 acknowledged writes per engine matched the live counts and the SQLite restores. MySQL used four pooled connections. SQLite used WAL with full synchronization and either four competing connections or three readers and one dedicated writer. The workload alternated writes to access logs and a shared counter, with email, membership and domain lookups for reads.

Compare engines within the same host. The runner used a disposable local MySQL schema. Its disk and latency differ from EC2. These are short synthetic runs, with no sustained traffic or Lambda network hop. Each p95 is the time in milliseconds within which 95% of operations completed, including queueing.

### Demo EC2 · t3.medium with gp3

| Engine | Concurrent | Writes | Ops/s | p95 ms | Read p95 ms | Write p95 ms | p99 ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| SQLite · four writers | 1 | 10% | 2,970 | 2.31 | 0.18 | 2.58 | 2.54 |
| SQLite · one writer | 1 | 10% | 2,944 | 2.32 | 0.18 | 2.71 | 2.59 |
| SQLite · four writers | 16 | 10% | 3,234 | 22.2 | 20.71 | 36.94 | 37.1 |
| SQLite · one writer | 16 | 10% | 5,065 | 34 | 0.25 | 35.47 | 35.2 |
| SQLite · four writers | 64 | 10% | 3,942 | 68.15 | 67.62 | 81.23 | 81.63 |
| SQLite · one writer | 64 | 10% | 8,032 | 77.14 | 0.7 | 87.55 | 84.33 |
| SQLite · four writers | 64 | 50% | 1,154 | 191.76 | 176.16 | 204.74 | 246.8 |
| SQLite · one writer | 64 | 50% | 1,636 | 81.32 | 0.22 | 82.43 | 83.58 |

### Demo CI runner

| Engine | Concurrent | Writes | Ops/s | p95 ms | Read p95 ms | Write p95 ms | p99 ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| MySQL | 1 | 10% | 4,849 | 0.47 | 0.3 | 0.72 | 0.67 |
| SQLite · four writers | 1 | 10% | 14,559 | 0.25 | 0.07 | 0.33 | 0.29 |
| SQLite · one writer | 1 | 10% | 17,811 | 0.21 | 0.06 | 0.29 | 0.26 |
| MySQL | 16 | 10% | 14,595 | 1.99 | 1.87 | 2.33 | 2.38 |
| SQLite · four writers | 16 | 10% | 11,360 | 8.34 | 7.27 | 8.8 | 8.8 |
| SQLite · one writer | 16 | 10% | 50,713 | 2.98 | 0.11 | 4.08 | 3.75 |
| MySQL | 64 | 10% | 14,679 | 7.13 | 7.1 | 7.53 | 11.5 |
| SQLite · four writers | 64 | 10% | 28,136 | 8.62 | 8.51 | 10.56 | 17.4 |
| SQLite · one writer | 64 | 10% | 139,159 | 3.78 | 0.3 | 4.98 | 4.76 |
| MySQL | 64 | 50% | 9,776 | 8.62 | 8.73 | 8.36 | 8.97 |
| SQLite · four writers | 64 | 50% | 11,473 | 25.34 | 21.95 | 27.52 | 34.75 |
| SQLite · one writer | 64 | 50% | 33,782 | 4.11 | 0.11 | 4.26 | 4.46 |

### Local workstation

| Engine | Concurrent | Writes | Ops/s | p95 ms | Read p95 ms | Write p95 ms | p99 ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| MySQL | 1 | 10% | 283 | 27.74 | 0.35 | 50.59 | 40.6 |
| SQLite · four writers | 1 | 10% | 690 | 13.34 | 0.08 | 16.32 | 15.83 |
| SQLite · one writer | 1 | 10% | 624 | 13.2 | 0.1 | 25.39 | 24.8 |
| MySQL | 16 | 10% | 426 | 231.62 | 184.78 | 331.1 | 300.18 |
| SQLite · four writers | 16 | 10% | 487 | 156.64 | 130.91 | 206.96 | 207.71 |
| SQLite · one writer | 16 | 10% | 720 | 214.74 | 0.11 | 271.75 | 245.33 |
| MySQL | 64 | 10% | 403 | 278.35 | 272.65 | 346.93 | 331.98 |
| SQLite · four writers | 64 | 10% | 543 | 442.59 | 428.94 | 514.77 | 569.77 |
| SQLite · one writer | 64 | 10% | 738 | 857.2 | 0.19 | 906.91 | 903.54 |
| MySQL | 64 | 50% | 75 | 1481.34 | 1528.15 | 1407.63 | 1732 |
| SQLite · four writers | 64 | 50% | 118 | 1532.68 | 1447.52 | 1626.43 | 1975.76 |
| SQLite · one writer | 64 | 50% | 149 | 884.64 | 0.14 | 912.02 | 1115.23 |

### API church lookup over loopback

These requests exercised one HTTP endpoint in the trial process on each machine. They exclude API Gateway, Lambda and the remote worker connection.

| Host | Concurrent | Requests | Requests/s | p95 ms | p99 ms |
|---|---:|---:|---:|---:|---:|
| Demo CI runner | 1 | 512 | 1,018 | 1.43 | 2.3 |
| Demo CI runner | 16 | 512 | 1,632 | 16.69 | 36.42 |
| Demo CI runner | 64 | 512 | 1,783 | 158.59 | 225.25 |
| Local workstation | 1 | 512 | 1,435 | 1 | 1.38 |
| Local workstation | 16 | 512 | 2,067 | 12.9 | 29.72 |
| Local workstation | 64 | 512 | 2,096 | 137.13 | 192.72 |

## Before a live switch

1. Define identity and routing keys. MySQL utf8mb4_0900_ai_ci on local users.email and churches.subDomain treated accented variants, non-ASCII case variants and equivalent Unicode compositions as equal in synthetic checks. SQLite NOCASE did not. Test uniqueness, account recovery and domain matching with canonical keys.
2. Remove the legacy people join. The test adapter provided an empty view and imported the tenant layout from MySQL metadata. Make provisioning and versioned upgrades work on a clean installation without a MySQL source. Exercise all clients and external integrations.
3. Run sustained traffic through a separate demo API Gateway and Lambda deployment with one writer. Compare against the current service using real peak request mixes. Monitor queue time, lock failures and login latency.
4. Rehearse a coordinated snapshot across schemas, failover, and rollback that preserves writes made since cutover. Ensure the previous writer cannot keep writing after failover. Test recovery time against the agreed outage budget.

An earlier local run with four SQLite writers failed the expected count check. That version of the test lacked separate acknowledgement counts. The cause remains uncertain. Subsequent tests compare successful responses with committed and restored counts and separately flag rejected operations.

A separate local repeat under concurrent disk activity reproduced a shortfall with four competing writers. SQLite rejected two writes with SQLITE_BUSY after the three-second busy timeout, one in each 64-client scenario. All 3,598 acknowledged writes were present on disk and after restore. The dedicated writer completed all 3,600 writes with no errors and both counts matched after restore. The test intentionally returned failure for the two rejected requests. This explains a way the first run could have failed. Its exact cause cannot be recovered.

The normal API suite passed 3,841 tests with 11 skipped. Seven optional MySQL tests passed separately after adjusting a disposable test fixture to use local credentials, allow time for schema creation, and apply the existing workflowSteps.instructions migration. The original fixture omits that migration. Four Stripe tests require sandbox credentials and remain unverified. These baseline tests do not certify full API compatibility with SQLite.

[Demo results](https://github.com/ChurchApps/Api/actions/runs/49675341222) · [Reproduction guide](https://github.com/ChurchApps/Api/blob/e6c0f288/tools/shared-trial/README.md) · [Production disk audit](https://github.com/ChurchApps/Api/actions/runs/49672511458)
