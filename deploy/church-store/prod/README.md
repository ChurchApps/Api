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
allows access to staging and conditional production uploads for the trial ID. The shared application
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

## Production backups for Hchi650pfrH

Use the production bucket output of `api-prod-church-storage`. Open
`production/churches/Hchi650pfrH/<UTC timestamp>-<unique suffix>/Hchi650pfrH.sqlite`.
Choose by the snapshot timestamp. Publication time can reflect a historical backfill.
The immutable church ID determines both the folder and the downloaded filename.
Treat all copies as sensitive.

The installed worker checks for changes once per minute, including writes still
in the SQLite WAL. It creates a consistent snapshot, uploads it directly to
the private production bucket, and verifies the SHA-256 checksum returned by S3.
Its instance role permits uploads for this ID only. The worker cannot list,
read, replace or delete backups. If the object already exists, a retry adds a
unique suffix to the snapshot directory. The filename stays the same.

Retention is 30 days. Earlier copies in staging expire under that policy.
The temporary publisher has been removed. Synthetic rehearsals, initial
transfer exports and deployment assets still use staging. Preserve the
original transfer state and its receipts for recovery.

Run **Ironwood production storage** on main with **verify** to take a fresh
backup and verify its location, encryption, version, checksum, SQLite integrity,
schema, church identity and live service data. The workflow uses a private
function to read the backup and leaves the live database in place. For a return
to MySQL, **rollback** pauses requests, drains existing work, freezes writes,
uploads a final snapshot and checks the restored records before routing back.
The worker must be reachable for this procedure. There is no automatic failover.
