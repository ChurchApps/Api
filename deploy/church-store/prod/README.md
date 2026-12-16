# Production church storage

Production uses SQLite for both the [shared directory](../../prod-directory/README.md) and the individual church files. New churches use the registrations worker. Ironwood and the internal pilot retain their dedicated workers. A missing assignment blocks access. The former MySQL directory is stale.

Changed church files are backed up every 15 minutes with one weekly copy. Use the shared directory runbook to verify the backend. The steps below describe the historical rollout. Do not apply legacy registration, migration or rollback commands to a live SQLite directory.

## Historical registration rollout

1. Run **prepare** once to provision the private worker and initialize the
   directory with MySQL as the default. Deploy the production API with
   registration routing enabled in all seven functions.
2. Run **exercise** to test the live relay, a new file and both S3 copies
   using synthetic users and a disposable local directory. This leaves a
   synthetic file without a production account or directory entry.
3. Run **enable** to verify the deployment and set the default to `sqlite2`.
   Use **pause** to send future registrations back to MySQL. Both actions
   check that the existing assignments stay unchanged. Keep routing deployed
   after pausing so earlier SQLite registrations remain accessible.

Demo has a separate **demo-admissions.yml** workflow and storage directory.

# Production storage staging

Use **Stage private production SQLite storage** manually from main. Leave
**audit_only** checked for a read-only verification. Uncheck it only for
initial provisioning or a retry after failed provisioning. The job builds
the six schemas from repository migrations in a disposable local MySQL
service before loading AWS credentials. It checks the production Lambda
revision, without opening a production database connection. No church
records or production secrets are bundled. The production API, admission settings, directory and IAM
roles remain unchanged by this staging workflow. See the production trial below.

The CloudFormation stack `api-prod-church-storage` contains a
separate versioned S3 bucket and an isolated VPC. The worker has no inbound
rules, public IP, instance profile or path to another VPC. A gateway endpoint
allows access to staging and scoped production backup uploads. The shared application
role is explicitly denied access. Four signed URLs expire after 30 minutes.
One downloads the code bundle, and the other three are encrypted conditional
writes of the synthetic backup, checksum receipt and reboot result.

The workflow launches one tagged instance in this subnet outside CloudFormation.
A host-local mTLS probe provisions a random synthetic file on an empty disk.
The worker reboots, verifies the record, removes the probe's client key and
stops. A separate runner checks the object digest, restores every table and
checks a new write across another restart. The instance remains stopped
with a 10 GiB encrypted system disk and a retained 16 GiB encrypted data disk.
EBS and S3 storage charges continue. Staged objects expire after 30 days.
Reruns audit the existing stopped host and recheck the original snapshot
within that window. They never replace it or refresh an expired backup.
A cancelled job can leave an unverified staging host. Review its StageToken
and disk attachments before cleanup. Never recycle a populated data disk.

This is a storage rehearsal. The signed URLs cannot support ongoing backups.
Before accepting customer data, verify live MySQL schema compatibility from
inside the production network, configure a production-only backup writer,
replace the probe identities with production worker and bridge credentials,
limit callers, enable alarms and test a private production API registration,
login, rollback and recovery. Keep public admissions disabled until approved.

**compare_live** optionally checks the current production table definitions
and indexes. The temporary Lambda uses the production network and existing
execution role. Its published version accepts only the digest-bound request
for that run, opens one TLS connection at a time, reads information_schema
in read-only transactions and returns tenant definitions to the temporary runner directory. Only difference labels and counts are logged. Credentials
stay out of function code, configuration and logs. The runner deletes the
temporary function on exit. Check for a leftover church-store-compare
function if the runner is forcibly terminated.

### Private registration and rollback

Check **private_canary** and uncheck **audit_only**. The existing staged
host must pass its read-only audit. The job projects production metadata
onto the 134 active tables and recreates the observed column and index
differences in disposable MySQL on the runner. It accepts only the exact
extra names in `projection.cjs`. These include old copies and doing.notes,
which collides with membership.notes. No rows from those tables are read
or moved. Existing churches need an ownership and retention review before
any transfer. A strict full inventory comparison still reports those differences.

The API listens only on loopback and uses generated secrets and seeded
fixtures. The new synthetic church is the sole SQLite assignment. Calls
go through a temporary IAM Lambda that verifies a short-lived Ed25519
signature, then uses mutual TLS to reach a fresh encrypted EC2 worker.
The only inbound rule on that worker is TCP 443 from the staging Lambda
security group. The workflow does not update the live API or its network,
IAM policies or roles. It reuses the existing Lambda execution role.

The worker snapshots changed files every five seconds for this test. It
has twelve pairs of conditional upload URLs that expire in 25 minutes.
The runner checks two successive backups, verifies their SHA-256 digests,
stops the test instance and restores to the scratch directory. It checks
login, person identity, service writes and the MySQL control church. Normal
cleanup deletes the temporary Lambda, instance and its security group.
Check for leftover church-store-canary resources after forced cancellation.
The private test does not enable public registration or ongoing backups.

## Scheduled SQLite backups

Use the Bucket output of `api-prod-church-rolling` in us-east-2.
Each SQLite church has two encrypted, unversioned S3 objects.

| Key | Contents |
| --- | --- |
| `production/churches/<churchId>.sqlite` | Latest committed snapshot, checked every 15 minutes and uploaded when changed |
| `production/weekly/<churchId>.sqlite` | A single recovery point replaced seven days after the previous successful weekly upload |

Both keys store gzip objects with a `.sqlite.gz` download filename. Verify
the S3 SHA-256 on the compressed bytes, then decompress before opening the
SQLite file. The local receipt tracks the original SQLite digest to avoid
uploading unchanged files. Registration and MySQL imports create 2,048-byte
pages. Restoring a backup preserves the source database's page size.

Both copies are seeded on the first sweep. Subsequent sweeps include committed
WAL data. The worker verifies the SHA-256 returned by S3 and persists independent
upload receipts in the church's local backup directory. Restarting a worker
does not reset the weekly schedule. An idle church may have an old current
object. Neither key expires while idle. Include both keys when intentionally
retiring a church under the data retention policy.

The worker can replace its two objects. Its role does not grant reads, lists
or deletes. These copies do not protect against compromise of the worker's
write credentials. Preserve protected recovery points separately for transfers.
The prior timestamped uploads in `api-prod-church-storage`, synthetic tests,
and operation-specific migration and rollback snapshots keep their 30-day
expiration. Do not disable versioning on that bucket.

Run **Ironwood production storage** or **Production SQLite pilot** on main
with **verify**. Verification checks both rolling copies, their SHA-256
checksums, encryption, database integrity and church identity. It leaves
the live file in place. To return Ironwood to MySQL, **rollback** pauses
requests, drains existing work, freezes writes, saves a separate final snapshot
and checks restored records before routing back. The worker must be reachable
for this procedure. There is no automatic failover.
