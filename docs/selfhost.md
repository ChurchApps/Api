# Run the API on your own server

This is a new, empty installation of the ChurchApps API. It needs neither AWS nor MySQL. It does not include the B1 web apps. A server with existing MySQL data needs a separate migration before switching. Never point a new instance at an existing live installation's storage.

## Docker Compose

From the Api checkout, run the following command with Docker Compose v2 or later.

```sh
docker compose up --build -d --wait
curl -fsS http://localhost:8084/health
```

The API and WebSocket listener share port 8084 on the host's loopback interface. Set API_PORT if that port is taken and update CONTENT_ROOT to match the new URL. Docker creates private keys on the first boot. Keep the Compose project name and volume names stable across upgrades. Only one server may open a data volume.

To include the optional Lessons API, check out ChurchApps/LessonsApi beside Api, set LESSONS_API_URL to the browser-accessible Lessons URL and enable the profile.

```sh
LESSONS_API_URL=http://localhost:8090 docker compose --profile lessons up --build -d --wait
curl -fsS http://localhost:8090/health
```

The local Lessons installation starts with an empty catalog. Without this profile the API defaults to https://api.lessons.church. The two containers share API credentials via a volume mounted read-only by Lessons.

## Local Node

Use a current Node 24 LTS release with node:sqlite authorizers. Start from the Api checkout with a clean shell. Do not export legacy database or hosted deployment variables.

```sh
corepack enable
yarn install --immutable
yarn exec tsc -p tsconfig.prod.json
yarn copy-assets
node --test tools/selfhost/smoke.test.mjs
node tools/selfhost/start.mjs
```

This launches a single process with HTTP, WebSockets, scheduled jobs, the directory and church workers. The smoke test exercises a temporary database, registration, disk uploads, restart, account privileges and the Bible request boundary. Node stores the databases and keys in .storage and uploads under content in the current directory. Override API_SQLITE_HOME and API_KEYS_DIR for private storage outside the checkout. Set PORT to change the listener port. Keep the host firewall closed to outside clients during setup.

## Accounts and hosting

Point your own B1 client at the API and register a user and church. Registration grants ownership of the new church. A public signup cannot claim server-wide administrator privileges. For server administration, verify the account ID and email directly with the owner. Grant access from the host shell and sign in again.

```sh
docker compose exec api node tools/selfhost/grant-admin.mjs USER_ID EMAIL
# For a local Node installation
node tools/selfhost/grant-admin.mjs USER_ID EMAIL
```

With email disabled, registration returns a one-time login credential directly to the signup client. This does not verify mailbox ownership. Keep the service private until you configure and test mail delivery, password recovery and access controls. Set MAIL_SYSTEM and the SMTP settings in compose.yaml via the environment or a private .env file. For Node, export configuration in the shell. Use a reverse proxy with HTTPS and WebSocket forwarding. Set CONTENT_ROOT to the public API URL ending in /content, and set B1ADMIN_ROOT, B1APP_ROOT and LESSONS_CONTENT_ROOT for your own site. Serve uploads from a separate origin for an internet-facing installation. Never expose storage or secret directories.

Bible lookups require outbound HTTPS to api.churchapps.org. Only public reading, translation and search routes are forwarded. Search terms and passage references go to the hosted service. Authorization headers, cookies and other client headers stay local. Responses are uncached. No copyrighted Bible text or verses database ships with this installation. Do not enable proxy caching for /content/bibles.

## Data and recovery

| Compose volume | Contents |
| --- | --- |
| api-data | /data/shared.sqlite, /data/churches/CHURCH_ID.sqlite and local church snapshots |
| api-content | /app/content uploads |
| keys | /keys/jwt and /keys/encryption |
| lessons-data | Optional Lessons database and content |

### Automatic schema upgrades

Install the new API release using the same project name and volumes. For this repository run `docker compose up -d --build --wait` after updating the checkout. For a standalone Node service, rebuild the API and restart it with the original storage and keys. For a B1Admin stack, use `./deploy/b1 upgrade` from its installation folder. There is no separate SQL command or migration flag.

The API validates and upgrades the shared directory before accepting requests. The church worker applies required upgrades on first use before serving an older church. A direct request queues any missing optional indexes for that church. The worker builds them after a quiet interval. Startup, timers and backups leave optional indexes alone. Restored files use the same version checks. An upgrade uses a checked copy so conflicting or invalid data cannot silently replace the original. If an upgrade fails, preserve the original file and backups, inspect the worker logs, and fix the underlying issue before retrying. Never change `PRAGMA user_version` by hand.

For releases that change a column's name or type, the developer must supply an explicit versioned migration with the conversion rule. Released SQL steps, baseline layouts and receipts are immutable. The worker runs these steps automatically, including after a skipped release. It cannot infer whether two columns have equivalent meanings.

### Recovery

The church worker periodically checks for changes and keeps local snapshots. Local copies do not protect against disk loss. Before upgrades and as part of regular backups, stop both services with `docker compose --profile lessons stop` and take encrypted off-host backups of every volume together, preserving keys, ownership, file permissions, SQLite journals and WAL files. Start them again with the same profile and project name. To restore, stop the services, restore a matching set to clean volumes, start the stack and verify sign-in, church selection, uploads and the health endpoints. Losing the encryption key makes encrypted credentials unreadable. Do not use `docker compose down -v` on a live installation.
