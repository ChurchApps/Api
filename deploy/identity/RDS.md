# RDS retirement review

Run **Verify production SQLite backup coverage** from main. Its daily schedule is 19:43 UTC. The read-only job uses the existing storage audit role. It reads backup metadata, RDS instance metadata and CloudWatch metrics in us-east-2. It never connects to a database, reads snapshot contents or modifies RDS. It reports the two pre-cutover MySQL-compatible instance names and summary fields. If the count changes or a newer instance appears, confirm the scope before revising the inventory. The first report should be checked against the known production and demo resources.

## Manual client review

Run [SQLite operations](../../.github/workflows/sqlite-operations.yml) on main with stage **Prod** and operation **rds-consumers**. This manual check uses existing maintenance credentials. It covers the known production Aurora instance and its cluster, the standalone demo instance and MySQL proxies targeting them. It reads AWS configuration and metrics only. It makes no database connection, resolves no host, fetches no secret-store values and saves no configuration files.

* The report covers the last 1,440 whole UTC minutes. It shows missing or ambiguous minutes, peak observations and the last positive minute for both DatabaseConnections and ConnectionAttempts on each instance. Recent samples can still change. For each matched proxy it uses the [RDS Proxy metrics](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy.monitoring.html) summed by proxy for each minute. Client connections, borrowed connections and query counts help distinguish possible active use from a retained backend pool. Missing metrics are inconclusive.
* The Lambda review covers the Api demo and production stacks, AskApi Demo, Staging and Prod, and LessonsApi Prod. **latest** covers current stack functions. **additional** covers other functions under these exact project and stage prefixes. **alias** counts distinct published versions selected by aliases or positive routing weights. **otherPublished** covers remaining [retained versions](https://docs.aws.amazon.com/lambda/latest/api/API_ListVersionsByFunction.html), which can still be invoked directly by a qualified ARN. Groups with no configurations are omitted.
* A throttled Lambda metadata page gets up to four retries with backoff. The report retains earlier pages and checks subsequent functions if a read fails. **routingUnknown** holds versions whose alias status could not be determined. An alias target omitted during pagination gets a separate version lookup. A recovered read raises a warning only. Unresolved gaps fail the operation after the partial report is printed. **noEnvironment** counts configurations without variables. Missing settings on a current stack function and explicit environment errors require review.
* Each configuration contributes at most once to each count. A case-insensitive MySQL URL or a connection setting is a lead even without a known host. The instance, cluster and proxy counts match known endpoint strings in memory, including custom cluster and proxy endpoints. The group counts compare Lambda security group assignments with directly referenced source groups on the database or proxy port. A group match cannot establish access or activity.
* Treat unreadable configurations, dynamic discovery, custom DNS aliases, external jobs and workloads outside these prefixes as unresolved. The report never reads query text or logs. It cannot prove which client used a particular connection or authorize retirement.

### Optional Performance Insights sample

Only when the known production Aurora instance already reports Performance Insights enabled, the manual review requests [DescribeDimensionKeys](https://docs.aws.amazon.com/performance-insights/latest/APIReference/API_DescribeDimensionKeys.html) for `db.load.avg` over the latest 60 whole UTC minutes, shortened to exclude any time before cutover. It uses just two [dimensions](https://docs.aws.amazon.com/performance-insights/latest/APIReference/API_DimensionGroup.html), `db.user.name` in `db.user` and `db.name` in `db`. It never requests SQL, hosts or session details. The CLI pipes values to the in-memory classifier. Only category counts and availability flags reach the report. The check never enables the feature or grants access.

Each count represents a returned dimension key with positive sampled load. User categories distinguish known internal accounts, other names and missing or placeholder labels. The database categories distinguish known system, Api and Lessons schema names, other names and missing or placeholder labels. Matching is exact. Other names may include additional system activity. The two lists are independent. Neither identifies a connection owner or proves who issued a statement. Idle sessions can be absent.

A token or a full 25-key page sets `possiblyTruncated`. The diagnostic never requests a second page. Disabled collection, missing or empty results, misaligned times, denied reads and partial coverage are inconclusive. Keep the separate Aurora review even if every sampled key is internal.

## Interpreting activity

The observation checkpoint is **2026-12-16 19:00 UTC**. A last positive sample before that time can reflect the former workload. A positive sample in or after that minute calls for investigation. If a later client cutoff is confirmed, restart the observation window from that point.

- [DatabaseConnections](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-metrics.html) counts client network connections. Read the latest valid minute, its maximum and freshness first. A positive sample shows client activity at that time. It cannot identify the client, establish that the client is still connected or show whether it was writing.
- MySQL [ConnectionAttempts](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-metrics.html) includes unsuccessful attempts. A positive minute with zero connections sampled can indicate a short connection or a failed login. Check dormant schedules, retry loops, external imports and monitoring. The report counts **minutes** of activity. It does not estimate a client count.
- Adjacent positive minutes form a run. A start requires a preceding observed zero. The report lists up to three spacings that occurred at least three times between starts, within uninterrupted coverage. Compare them with known schedules. A matching interval is a lead only. A continuous run can represent multiple clients.
- The stable window covers 10,080 distinct minutes. The following ten minutes are provisional to allow for publication delay. Gaps, duplicates and ambiguous samples in the stable window block review. Positive provisional samples also block it. No data is inconclusive. The [CloudWatch query](https://docs.aws.amazon.com/AmazonCloudWatch/latest/APIReference/API_GetMetricStatistics.html) uses daily segments to stay within the service limit.

### Aurora MySQL

The daily audit also compares [Aurora MySQL metrics](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.AuroraMonitoring.Metrics.html) for up to 24 stable post-cutover hours. It lists the three most common positive connection maxima and how many minutes each occurred. Aurora excludes its own internal sessions from this client metric. Repeated equal maxima cannot establish that the same client stayed connected.

Each diagnostic line counts minutes with a valid pair of observations for that metric and DatabaseConnections. Positive minutes are grouped by whether connections were positive, zero or unknown. Missing and ambiguous observations cannot establish inactivity. An unpaired positive minute can reflect ambiguity in either metric.

- Compare ConnectionAttempts and LoginFailures with the connection counts. Sustained connections with few attempts could be retained sessions. Repeated attempts with failed logins can indicate a retry loop.
- SelectThroughput measures SELECT statements. DMLThroughput covers inserts, updates and deletes. DDLThroughput includes changes such as creating or altering tables. Positive rates call for investigation even when the sampled connection count was zero. Coincidence in the same minute cannot attribute work to a particular client or establish that a write committed.

Aurora always requires a separate cluster and recovery review, even with complete, quiet observations. These checks make no changes.

## Readiness gates

1. Wait for at least seven full days after the last cutover and any later observed activity. The earliest passing checkpoint is **2026-12-23 19:10 UTC**. Require a fresh sample and complete quiet stable windows for both metrics on each instance. Monthly jobs and external clients still require independent review.
2. Confirm service ownership of both instance names. Check deployed Api, AskApi and LessonsApi configurations, pinned releases, rollback jobs, schedules, private scripts, third-party integrations and any other databases sharing either instance with their owners. Keep secrets and hostnames out of reports. Resolve unexplained activity before proceeding.
3. Check current SQLite assignments, application health, recent writes, backup coverage and independent restore drills for the directory, church files, archived churches and Lessons. Restrict hosted Bible data to its authorized environment throughout recovery. Metadata checks cannot prove an object is restorable.
4. Confirm instance status, encryption, key access, automated backups, deletion protection, pending changes, replicas, dependencies and required retention. Escalate a cluster, replica, unencrypted source, absent backups or missing metrics for a separate recovery plan. Keep deletion protection in place.

## Separately authorized snapshot and recovery

After these checks, record the account, region, instance IDs, approved retention period, key owner and recovery owner in a private change record. Under separate authorization, [create a manual DB snapshot](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_CreateSnapshot.html) of each approved, available instance. Use a unique UTC-stamped name. Keep each snapshot private and encrypted. Wait for available status and verify the source, timestamp, encryption key and sharing settings. Preserve existing backups.

[Restore the snapshot](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_RestoreFromSnapshot.html) to a new isolated private instance with no application or public access. A DB snapshot includes every database on that instance. Have authorized operators verify expected databases, integrity and representative counts, record recovery time, then clean up the temporary restore under the change approval. Never reconnect current applications to stale MySQL data.

A successful rehearsal supports a later retirement decision. This audit grants no permission to stop or delete anything. Recheck activity and recovery immediately before a separately approved retirement. Preserve the final recovery point and reconcile any writes discovered since the rehearsal.
