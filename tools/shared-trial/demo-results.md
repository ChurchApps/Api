# Live demo SQLite results

December 15, 2026, Central time. API revision ac3e82b7.

**Keep the production directory on MySQL.** The demo rollout passed the targeted checks. The demo has four active churches. It cannot establish capacity for the production population, and the new directory handles sign-in and routing for every church.

## What changed

The [cutover](https://github.com/ChurchApps/Api/actions/runs/49693015099) moved three MySQL churches, retained the fourth SQLite church, and copied 9,737 shared rows in 55 tables to directory schema 5. All nine demo handlers had zero database connection settings after the change. The original MySQL data is stale. The API still uses API Gateway and Lambda. Shared SQL requests cross a Lambda relay to a separate EC2 worker. Tenant requests continue to use the existing church worker.

The first attempt paused demo and stopped before copying data. The guard now checks the demo host together with the schema and verifies the connection against both the deployed demo settings and the demo parameter path. A read-only export rehearsal precedes the traffic pause.

The first registration check failed after migration. The registration path needed to read the shared layout before the new church had a file. The demo worker also required its original nullable event registration flag. The [corrected deployment](https://github.com/ChurchApps/Api/actions/runs/49698316875) passed [registration, person selection, re-login, tenant isolation, reports, public routes, API keys, roles, screen pairing and client checks](https://github.com/ChurchApps/Api/actions/runs/49698895278). The synthetic church was archived. The directory then had five assignments and four active churches. The preceding half hour included 62 scheduled jobs and no recorded job failures.

The [backup audit](https://github.com/ChurchApps/Api/actions/runs/49698332393) verified both shared recovery points and 33 church IDs in each generation before the final registration check. Of these, 29 were retained outside the directory. The audit made isolated restores and verified the schema in both directions, bucket privacy, encryption, versioning settings and mutual TLS. Never promote an unassigned file based only on its presence in S3.

## Timing

Run `node tools/shared-trial/demo-comparison.mjs --demo` from the API checkout. This sends one warm-up per route and 240 measured calls from the same machine. The synthetic demo account signs in and reads church lookups, the current church, person fields and attendance services. It writes normal login activity. Each concurrency level includes 80 samples, only four of which are sign-ins.

| Concurrent requests | Before, median / p95 ms | SQLite run 1 | SQLite run 2 | SQLite run 3 |
|---|---|---|---|---|
| 1 | 60 / 269 | 88 / 217 | 89 / 220 | 85 / 109 |
| 4 | 61 / 455 | 86 / 476 | 89 / 473 | 89 / 555 |
| 8 | 63 / 627 | 88 / 402 | 89 / 612 | 87 / 333 |

All 960 measured requests passed across the four runs. At concurrency eight the median sign-in took 416 ms before the switch and 616, 581 and 565 ms afterwards. Worst individual responses were 9.8 seconds before the switch and 9.3 seconds afterwards. Cold starts, client network and changing background load may affect the results. The church data moved too, so this comparison cannot isolate the database engine.

A local instrumented sign-in used about ten directory calls. Adding ten milliseconds of synthetic delay to each call increased elapsed time from 75–79 ms to 145–149 ms in two pairs of runs. Measure actual per-call times and batch independent directory reads before expanding. The separate local multilingual load test completed 16 simultaneous searches over 15,000 synthetic churches twice after splitting work between two readers. Its slowest searches took 2.37 and 2.18 seconds. That test excludes Lambda and network time.

## Coverage and recovery limits

The API suite passed 3,845 tests with 11 skips. All 24 focused tests passed with a loopback MySQL fixture. B1Admin passed 10 hosted checks and B1App passed 11. Additional browser flows used local clients against the demo API for B1Checkin, B1Transfer, FreePlayAdmin and WorshipCommons. FreePlay pairing passed through the API. Native TV playback remains unverified.

The broader local browser suites ran against synthetic MySQL data without external network access. The failures below need separate triage. They do not establish SQLite regressions.

| Client | Passed | Failed | Skipped | Did not run |
|---|---|---|---|---|
| B1Admin | 1,073 | 105 | 11 | 283 |
| B1App | 508 | 58 | 5 | 75 |
| B1Checkin | 9 | 24 | 2 | 0 |
| B1Transfer | 16 | 0 | 0 | 0 |
| FreePlayAdmin | 20 | 3 | 0 | 0 |
| WorshipCommons | 127 | 62 | 8 | 14 |

B1Transfer passed all 16 cases on both engines from matching initial data. After correcting the Vite API override, the regular build passed all 16 on a fresh SQLite seed. FreePlay had one package and branding version mismatch. B1Admin had six type-check errors.

Before migrating production, rehearse rollback of post-cutover writes to separate source schemas, check the production population for conflicting account and domain keys, and measure recovery of the actual shared worker with concurrent traffic. The local rollback rehearsal uses a disposable database. The demo worker has one writer in one availability zone. A stale MySQL copy cannot recover new writes, and an older S3 copy can lose changes since the last upload.

Legacy demo reset jobs skip their MySQL work while SQLite is active. In demo the abandoned-church operation archives the directory entry and the optional MySQL conversation cleanup procedure is skipped. Include retention behavior and scheduled work in any production rehearsal.
