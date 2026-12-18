# Local ChurchApps development

Use Node 24 or newer, the repository's Yarn version via Corepack and a POSIX shell. Check out the clients you want as sibling folders of this API checkout. Use the matching client changes for local endpoint support and disposable browser tests.

```sh
./churchapps install all
./churchapps doctor all
./churchapps dev all
```

If your client worktrees share a suffix, set it before launching. For example, `export CHURCHAPPS_CLIENT_SUFFIX=-selfhost` selects B1Admin-selfhost, B1Transfer-selfhost, B1Checkin-selfhost and B1App-selfhost.

With dependencies installed, `./churchapps dev` starts the SQLite API, B1Admin and B1Transfer. Choose individual services with `./churchapps dev api`, `./churchapps dev admin app` or `./churchapps dev checkin app`. The API always starts. Start the app with the kiosk to exercise guest registration. Sign in as **demo@b1.church** with password **password**, then choose Grace Community Church. Use synthetic data only. Keep all services private to this machine.

| Service | Preferred local address |
| --- | --- |
| SQLite API and WebSocket | http://127.0.0.1:18084 |
| B1Admin | http://127.0.0.1:13101 |
| B1Transfer | http://127.0.0.1:13102 |
| B1App | http://grace.localhost:13301 |
| B1Checkin | http://127.0.0.1:18096 |

If a port is occupied, use the address in the output. The kiosk runs a static web export. Allow time for Metro to build it and restart after code changes. B1App mirrors the source into a separate Next workspace so the regular dev server can keep running. Restart to pick up changes to its build configuration. Admin and Transfer use their working trees and Vite's normal environment files, with local API addresses supplied by the launcher. Optional services such as Lessons, Bible lookups and hosted payment or communication providers are outside this stack. Local sign-in and attendance need no cloud credentials.

Stop with Ctrl+C and wait for shutdown. A single stack runs per API checkout. Its directory is `.storage/stack`, separate from the normal API development database. If a process is forcibly terminated, check `.storage/stack/running/pid` and shut down any surviving children before removing the stale `running` directory.

## Save or reset a local scenario

With the stack stopped, run any of these commands from the API root.

```sh
./churchapps snapshot before-import
./churchapps list
./churchapps restore before-import
./churchapps reset
```

Snapshots copy the development database, keys and local content. Treat them as private and keep them on the same checkout. Reset and restore move the old state to a timestamped snapshot. Reset reseeds on the next start. These commands are for local testing only.

## Browser checks

Install the Playwright Chromium browser from B1Admin with `yarn playwright install chromium` once. Then run from the API directory.

```sh
./churchapps test
./churchapps test calendar-conflicts.spec.ts engagement.spec.ts
./churchapps test website.spec.ts:1321
node --test tools/selfhost/dev.test.mjs tools/selfhost/engagement.test.mjs
```

The browser command starts a disposable SQLite process, builds an isolated copy of B1Admin and runs the engagement test by default. Filenames select other Admin specs. Add a line number to run one case. Selecting website.spec.ts also starts a temporary B1App from its sibling checkout so phone previews read the same disposable database. The host grace.localhost must resolve to loopback for this check. Read their requirements before running integrations. The demo account has server privileges only in the temporary fixture. Normal self-hosted installations are excluded by the browser guard. The disposable build and database are removed on exit. Browser artifacts remain under the private results directory shown in the log.
