# RDS retirement review

Run **Verify production SQLite backup coverage** from main. Its daily schedule is 19:43 UTC. The read-only job uses the existing storage audit role. It reads backup metadata, RDS instance metadata and CloudWatch metrics in us-east-2. It never connects to a database, reads snapshot contents or modifies RDS. It reports the two pre-cutover MySQL-compatible instance names and summary fields. If the count changes or a newer instance appears, confirm the scope before revising the inventory. The first report should be checked against the known production and demo resources.

## Interpreting activity

The observation checkpoint is **2026-12-16 19:00 UTC**. A last positive sample before that time can reflect the former workload. A positive sample in or after that minute calls for investigation. If a later client cutoff is confirmed, restart the observation window from that point.

- [DatabaseConnections](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-metrics.html) counts client network connections. Read the latest valid minute, its maximum and freshness first. A positive sample shows client activity at that time. It cannot identify the client, establish that the client is still connected or show whether it was writing.
- MySQL [ConnectionAttempts](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-metrics.html) includes unsuccessful attempts. A positive minute with zero connections sampled can indicate a short connection or a failed login. Check dormant schedules, retry loops, external imports and monitoring. The report counts **minutes** of activity. It does not estimate a client count.
- Adjacent positive minutes form a run. A start requires a preceding observed zero. The report lists up to three spacings that occurred at least three times between starts, within uninterrupted coverage. Compare them with known schedules. A matching interval is a lead only. A continuous run can represent multiple clients.
- The stable window covers 10,080 distinct minutes. The following ten minutes are provisional to allow for publication delay. Gaps, duplicates and ambiguous samples in the stable window block review. Positive provisional samples also block it. No data is inconclusive. The [CloudWatch query](https://docs.aws.amazon.com/AmazonCloudWatch/latest/APIReference/API_GetMetricStatistics.html) uses daily segments to stay within the service limit.

## Readiness gates

1. Wait for at least seven full days after the last cutover and any later observed activity. The earliest passing checkpoint is **2026-12-23 19:10 UTC**. Require a fresh sample and complete quiet stable windows for both metrics on each instance. Monthly jobs and external clients still require independent review.
2. Confirm service ownership of both instance names. Check deployed Api, AskApi and LessonsApi configurations, pinned releases, rollback jobs, schedules, private scripts, third-party integrations and any other databases sharing either instance with their owners. Keep secrets and hostnames out of reports. Resolve unexplained activity before proceeding.
3. Check current SQLite assignments, application health, recent writes, backup coverage and independent restore drills for the directory, church files, archived churches and Lessons. Restrict hosted Bible data to its authorized environment throughout recovery. Metadata checks cannot prove an object is restorable.
4. Confirm instance status, encryption, key access, automated backups, deletion protection, pending changes, replicas, dependencies and required retention. Escalate a cluster, replica, unencrypted source, absent backups or missing metrics for a separate recovery plan. Keep deletion protection in place.

## Separately authorized snapshot and recovery

After these checks, record the account, region, instance IDs, approved retention period, key owner and recovery owner in a private change record. Under separate authorization, [create a manual DB snapshot](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_CreateSnapshot.html) of each approved, available instance. Use a unique UTC-stamped name. Keep each snapshot private and encrypted. Wait for available status and verify the source, timestamp, encryption key and sharing settings. Preserve existing backups.

[Restore the snapshot](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_RestoreFromSnapshot.html) to a new isolated private instance with no application or public access. A DB snapshot includes every database on that instance. Have authorized operators verify expected databases, integrity and representative counts, record recovery time, then clean up the temporary restore under the change approval. Never reconnect current applications to stale MySQL data.

A successful rehearsal supports a later retirement decision. This audit grants no permission to stop or delete anything. Recheck activity and recovery immediately before a separately approved retirement. Preserve the final recovery point and reconcile any writes discovered since the rehearsal.
