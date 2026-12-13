# Church SQLite lab

**Decision after the local trial** — continue with a development pilot. Keep production on MySQL.
A church file can serve the kiosk, and the test restored edits to MySQL without changing a second church.
The remaining design question is which records belong to the platform when a church moves.

The trial ran in a separate clone at Api revision `abee8c3d`, branch `experiment/sqlite-lab`.
The browser build used B1Checkin revision `cd9e429`. These tools now live in the Api repository;
the browser runner reads the sibling `B1Checkin` checkout without modifying it.

## Results on December 12, 2026

| Local demo church CHU00000001 | Tables with churchId | Populated | Rows |
| --- | ---: | ---: | ---: |
| Membership | 38 | 23 | 1,959 |
| Attendance | 10 | 6 | 1,752 |
| Content | 35 | 28 | 955 |
| Doing | 24 | 15 | 106 |
| Giving | 13 | 9 | 625 |
| Messaging | 20 | 12 | 61 |
| **Total** | **140** | **93** | **5,458** |

1. **Export** took a consistent read-only MySQL snapshot, wrote one SQLite file and 239 secondary indexes, reopened it, ran integrity checks and compared all normalized row hashes. Two simultaneous church scopes passed tests with unfiltered reads, forbidden writes and a missing context.
2. **Optional provider** supplies Kysely instances through AsyncLocalStorage. Normal startup uses the existing MySQL path. Only the lab supplies scoped instances. Duplicate table names use module-specific physical names and connection-local views. Missing modules fail closed.
3. **Attendance** passed 11 read comparisons on synthetic fixtures and the existing 16 Attendance repository tests. A single serialized SQLite connection completed 100 concurrent visit/link operations. The Chromium kiosk scenario used local MySQL for Membership and SQLite for Attendance. It logged in, selected the demo service, searched for a household, chose a group and checked in. It verified HTTP 200, a pickup code and a new linked visit in SQLite.
4. **Offline comparison** matched 1,266 reads. The workload repeats six repository lookups across local demo IDs, adds a missing ID per repository and checks settings in four modules. One sequential run with connections open took 203 ms on local MySQL and 54 ms on SQLite. This is a small lookup benchmark. No production traffic was sampled.
5. **Reverse migration** restored the exported rows to temporary MySQL tables populated with a second church. After writes in all six modules and a deletion, an injected failure near the end rolled back both data and counts. A successful retry matched each normalized row and preserved the control church. Donations and allocations matched by currency. The local source already had 26 visit-session links with unresolved session IDs. Eleven relationship checks found no new orphans. The standalone verifier also accepted an edited export and refused a different church's file.

The kiosk uncovered an unsupported YEARWEEK call after a visit had already been saved.
The lab uses SQLite ISO week formatting for this query and checks both the API response and the persisted visit.
Week boundaries and non-UTC behavior still need wider testing.

## Run locally

From the Api checkout with Node 26, installed Api dependencies and the local MySQL 8.4 demo fixture, run

```sh
node_modules/.bin/tsc -p tools/sqlite-lab/tsconfig.json
tools/sqlite-lab/run.sh
tools/sqlite-lab/run.sh --localhost
tools/sqlite-lab/church.sh
tools/sqlite-lab/kiosk.sh
```

- The first runner uses only synthetic Attendance data. The default is SQLite only. The localhost variant creates two temporary MySQL schemas using the real Attendance migrations and removes those schemas at the end. The optional `--mysql` variant requires a separate mysqld 8 executable and remains untested.
- The church runner reads the Attendance connection setting from this checkout's `.env`. It requires a localhost demo configuration, pins the connection to 127.0.0.1 port 3306, and needs access to all six local schemas plus permission to create and drop a scratch schema. It never restores into the original tables. Temporary tables use CREATE TEMPORARY TABLE LIKE. Keep the local fixture idle for read comparisons. The MySQL replay follows the export snapshot.
- The kiosk runner repeats the church trial with a temporary B1Checkin archive, the local Yarn cache and installed Playwright Chromium. The temporary app forces same-origin API URLs because Expo static builds can default to production. Playwright aborts external page requests. The local API uses a fresh JWT secret, no delivery credentials and disabled webhook dispatch. The demo login can update local Membership login, rate-limit and audit records. No other checkout needs editing.
- To keep an export or rehearse an import into empty, temporary MySQL tables, use an absolute path to a new file. The verifier removes its scratch schema on completion. It never switches a live church.

```sh
folder=$(mktemp -d)
tools/sqlite-lab/church.sh export CHU00000001 "$folder/demo.sqlite"
tools/sqlite-lab/church.sh verify-restore CHU00000001 "$folder/demo.sqlite"
```

**Treat exports as sensitive.** The explicit export writes an unencrypted owner-only file that may contain private records and integration settings. Use trusted local fixtures only. Never commit or share these files. The automated church trial removes its temporary files. A hard process kill can leave temporary directories or scratch schemas.

## Before a production decision

- Review ownership table by table. The discovery rule includes all churchId rows in these six schemas, including userChurches, domains, logs, devices and payment settings. It omits global accounts, churches, shared catalogs, externally stored assets and tables reached only through indirect relationships. This is not yet a standalone backup or a complete self-hosted installation.
- Decide how identity, access revocation, global lookups and background jobs should work. The lab binds databases explicitly for tests. It never derives a live database path from a request.
- Test every report and workflow needed for a pilot. The lab covers sample reads and writes. Empty tables, schema evolution, collation, defaults, time zones, financial provider events and concurrent writers need further verification. Schema validation currently expects matching metadata. Existing dangling links should be reviewed before enforcing foreign keys.
- Measure peak Sunday traffic, large imports and recovery time. The prototype buffers one church in memory. Durable cutover, write draining, replication and real rollback remain out of scope until a separate production decision.
