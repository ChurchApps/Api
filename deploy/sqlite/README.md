# Hosted SQLite operations

Production and demo each use a shared SQLite directory and separate church files. API Gateway and Lambda still handle HTTP. A private worker owns the files. There is no MySQL fallback for a missing church assignment. The old directory and transfer scripts are historical. Never use the old MySQL snapshot to roll back a release.

## Release and verify

Use the **SQLite operations** workflow on main. Choose the stage explicitly. Check **inventory** for non-SQLite assignments, archive counts, pending operations and job index coverage. The inventory checks for churches missing an assignment as well as assignments using an unexpected engine. Follow the [read-only RDS retirement review](../identity/RDS.md) before considering a manual snapshot. Run the manual [rds-consumers review](../identity/RDS.md#manual-client-review) with stage **Prod** to check both environments for application references and proxy activity. It can miss connection strings fetched at runtime.

The **role** operation provisions the stage's API execution role. The API deployment adopts it with the dedicated role option and retains it on subsequent releases. The workers have their own permissions. Use **Roll out demo worker and confirm S3 backups** for demo and **worker** for production. Both require the expected previous deployment. Verify demo before rolling out production. **backup-access** updates only the backup permissions of the directory worker and, for **Prod**, all three church workers and their S3 endpoint. Run it before releasing a worker that needs a new backup key. It restarts nothing and rejects any other infrastructure change.

Run **canary** to exercise a synthetic SQLite file, S3 readback, a public read and restoration without assigning a church or creating a login. **Enable** repeats the test, checks the API role, tries one eligible file, then sets a limit of two churches per half hour on demo or ten on production. **Pause** stops new evictions. It leaves restoration available and does not cancel a transfer already in progress.

## Relay certificate expiry

Run **certificate-check** in **SQLite operations** for demo or production. It reads the configured client and pinned server certificate dates for both demo relays or every production route currently permitted by the runtime stack, including staged slots and any still-enabled legacy versions. It makes no worker calls, reads no application records and changes no credentials. The check cannot confirm which certificate the worker is currently serving.

The check runs before **inventory** and **signing-check**. The hourly demo privacy audit also checks the active demo relays. GitHub Actions warns within 45 days of expiry. Invalid, expired, missing or future-dated certificates fail the check. The existing demo church rollout still requires more than 30 days remaining. Coordinate certificate replacement on the worker and all affected relays before expiry. Rotating a signing slot reuses the same mTLS identities.

## Cold storage

Only the untouched migration cohort is eligible. A church must be older than 180 days and have no recent recorded login or membership access. Missing activity dates, integrations, scheduled work, forms, sites and special workers have additional exclusions. New and subsequently modified churches stay online. Registration checks the chosen church only. No process searches other churches for matching accounts.

The directory records the claim before the worker takes a snapshot. The worker holds off writes, uploads to the stage rolling bucket under `production/archive/<churchId>.sqlite` or `demo/archive/<churchId>.sqlite`, downloads it and verifies its checksum, schema, integrity and identity before removing the local database. Current, weekly and two-week backup keys remain independent. Public reads use temporary read-only copies. An authenticated selection restores the file and clears the claim. A pending claim is retried using the same token.

If pending counts persist, pause new archives and check worker health, available disk and S3 access. Preserve the marker, claim and backup objects. A missing active file requires recovery from a current backup. Never replace it with an older archive. Roll back only to a release that supports cold reads and restoration while any files are archived.

## Compatibility

The physical directory names `demoChurchStorage`, `demoOwnedRoutes`, `demoPublicOwners` and `demoStorageSettings` occur in both stages. They are retained for compatibility with deployed workers, old backups and signed schema migrations. They do not indicate which environment is running.

Scoped plan reminders have two storage keys. Volunteer reminders use `plan` and gap alerts for leaders use `plan:leaderGaps`. The API and reminder engine see `plan` for both. The first volunteer save alongside an older leader-only reminder moves that alert to its own key in the same transaction. Its ID, pending occurrences and scope are preserved. Roll forward from application failures or retain the current `ReminderDefinitionRepo` reader in any rollback of web and timer functions. Older readers can miss leader alerts.

**SQLite operations** → **inventory** compares the directory roster to current, weekly, two-week and archive metadata in the selected environment. Extra objects can include unassigned drill data. A name alone cannot establish ownership or justify removal. The inventory does not download or restore tenant files.

## Production relay signing

A random 256-bit root in the active slot under `/prod/sqliteSigning/{a,b}` is independent of login JWTs. Each relay receives a different HMAC key derived from that root. The API deployment reads one SecureString into a NoEcho parameter. The API runtime role has no read grant for the signing parameters. The four private relays have dedicated execution permissions, connect to the existing workers over mTLS and have no function URLs. They carry neither the root nor an Ironwood management key.

Use **SQLite operations** on `main` with stage **Prod**. It shares the production release lock. These steps leave the databases, EC2 workers and client URLs in place.

1. Deploy the compatible API once with **Deploy Prod** and the default `signing_promotion=keep`. On the first deployment, all nine functions acquire the `legacy` marker and keep their existing routes. Run **signing-check**. A mixed fleet or missing dedicated runtime role blocks staging.
2. Run **signing-stage**. It generates a fresh root only for the inactive slot, copies the worker endpoints and mTLS settings from the active routes, deploys four private functions in a separate stack and checks signed health. A health request signed with the legacy login key must be rejected. The runtime role gets exact invocation permissions for both sets during the handover. Run **signing-check** to confirm slot names, effective IAM permissions and health.
3. Set **Deploy Prod** `signing_promotion` to the staged slot, initially `a`. Preview with `plan=true`, then deploy the same choice. The deployment repeats health and rejection checks. Old and new API invocations can overlap. Keep CloudFormation automatic rollback enabled. Normal releases retain the active slot. A partial signing configuration fails closed and no write retries another relay.
4. Verify **signing-check**, **inventory**, the production directory **verify** checks, login, a tenant read and both dedicated worker probes. Review application errors and throttles. If promotion fails, leave the dual grants in place until rollback is complete. A previous signed slot can be reselected explicitly while its grant remains. Releases with older routing, roles or database settings are blocked by the rollback gate. After initial promotion, use a compatible signed build for a corrective deployment.
5. At least 20 minutes after the last API deployment, run **signing-retire**. It accepts only verified, unweighted application aliases following the signed `$LATEST` release. Pinned and weighted aliases require review. It checks for observed traffic on the inactive route before removing that route from the runtime role. A busy or uncertain handover can wait. The old functions, SSM history and recovery materials remain intact.
6. Separately, once no legacy transfer or administrator still depends on `ChurchAppsRole` invoking these old relays, **signing-restrict** can add an explicit invoke deny on only those four legacy functions and their versions. It checks the last hour of invocations with a three-minute reporting delay. CloudWatch may return no samples for idle functions. Confirm consumers independently. This does not delete any function or change any database.

For later rotations, repeat steps 2–5 with the opposite slot. Do not overwrite signing parameters by hand or publish credentials, environment snapshots or signed request bodies. Rotate TLS identities independently. Run `node --test deploy/sqlite/signing.test.mjs` on Node 24 to exercise the release guards, private relay permissions and error redaction locally.
