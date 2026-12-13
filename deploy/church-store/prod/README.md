# Production storage staging

Use **Stage private production SQLite storage** manually from main. Leave
**audit_only** checked for a read-only verification. Uncheck it only for
initial provisioning or a retry after failed provisioning. The job builds
the six schemas from repository migrations in a disposable local MySQL
service before loading AWS credentials. It checks the production Lambda
revision, without opening a production database connection. No church
records or production secrets are bundled. The production API, admission settings, directory and IAM
roles remain unchanged. All production churches continue to use MySQL.

The create-only CloudFormation stack `api-prod-church-storage` contains a
separate versioned S3 bucket and an isolated VPC. The worker has no inbound
rules, public IP, instance profile or path to another VPC. A gateway endpoint
allows access only to the staging prefix in this bucket. The shared application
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
