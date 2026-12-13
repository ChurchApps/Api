# Mixed church storage on demo

This pilot runs only in the demo API Lambdas in us-east-2. The separate
`api-demo-church-store` stack holds a private EC2 worker and a 16 GiB encrypted gp3
data disk. The web Lambda keeps authentication and the HTTP API. It invokes an
IAM-only Lambda in the storage VPC to execute individual parameterized queries.
Clients keep their URLs and tokens.

## Ownership

The MySQL membership directory is authoritative for churches, logins, role grants,
user-to-church links, domains and the storage registry. MySQL also handles shared
catalogs and service infrastructure. See `sharedTable` in ChurchStore.ts for the list.
Each newly registered church gets a file named with its server-generated ID. Creation
uses schema metadata from all six module databases and copies no church records.
The directory insert and the SQLite assignment commit together after provisioning.
Existing churches have no assignment and stay on MySQL. Re-registering or selecting
an existing church does not migrate it. Provisioning failure can leave an unreferenced
file, but cannot switch an existing church or register a MySQL replacement.

Authenticated controller actions use the verified church scope. Selection and
registration open explicit scopes for the target church. Public queries and jobs
without a scope can route through a bound churchId equality or insert. The worker
checks the file manifest and enforces churchId on each tenant table. Calls to an
unavailable store fail without replaying writes. Cross-church reports, joins between
global and tenant tables, jobs that discover records by unscoped scans, and MySQL-only
SQL still require validation. There is no automatic schema upgrade for existing files.
Each remote query adds a Lambda invocation. This is a demo pilot.

## Operation

1. Run **Provision demo church store** from main. It creates the stack and the
   empty assignment table if absent. Subsequent runs check readiness and do not
   upgrade the instance. The instance has no public IP or instance credentials.
2. The normal Deploy Demo workflow deploys the API. **Verify mixed demo churches**
   runs on demand. It uses the public demo fixture account and checks the original
   church, registers a synthetic church, checks data in both engines, and archives
   that test church. It does not send a test email or execute a payment.
3. The existing scheduled demo refresh truncates the directory and assignment
   table, then seeds MySQL fixtures directly. A reset removes access to newly
   registered demo churches. Their SQLite files remain on disk. Monitor space
   and review orphaned files before removing them.
4. Keep the assignment table and the disk together. Never remove the table,
   disable routing, or roll back to a MySQL-only deployment while active SQLite
   churches need their records. There is no automatic reverse migration.
   A worker outage affects SQLite churches. The disk is retained on stack deletion
   and the stack has termination protection. Neither provides replication or backups.
   A replacement worker must mount the existing volume in its availability zone.
   The first-boot artifact URL expires and cannot be reused for a replacement.

The independent, disposable Demo SQLite round trip workflow in `deploy/sqlite-demo`
uses a different stack and has no access to these files.
