# Demo SQLite directory

Demo is active on SQLite. Run **Demo shared directory** with the verify option for a live test or **Audit demo SQLite backups and preserve routing** for isolated restores. See the [verification results](../../tools/shared-trial/demo-results.md).

Demo allows NULL in content_events.registrationEnabled. The demo schema adapter preserves it on registration and recovery. A migration that tightens this constraint must cover existing rows and all backup generations before changing the worker.

The API URL, Lambda authorization and tenant file service stay in place. The directory is a separate encrypted volume in the demo VPC. Its relay authenticates over mutual TLS. Service restarts use systemd and require the data mount. The directory uses a write queue, transaction ownership and two read-only workers for multilingual scans. The worker replaces demo/shared.sqlite after changes at 15-minute intervals and demo/weekly/shared.sqlite every seven days in the private demo rolling bucket. It first copies the old weekly object to demo/biweekly/shared.sqlite, which is absent until the first rotation. If that copy fails, the weekly object stays and the next checkpoint retries. Query failures log a statement fingerprint and SQLite error number without data. The installation bundle is deleted after provisioning. Rebuild from a fresh reviewed bundle and retain the data disk on replacement. Rotate the private certificates before their one-year expiry.

The deployment verifies the SQLite flag and absence of legacy connection strings on every API handler. Online checks and isolated restores do not repopulate the live directory. Use the SQLite worker's schema sequence for future changes.
