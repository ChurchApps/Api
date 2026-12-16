# API workflows

Use [Deploy Demo](workflows/deploy-demo.yml) and [Deploy Prod](workflows/deploy-prod.yml) for releases. See the [deployment guide](../README.md#deploying) for local build checks, rollback and infrastructure updates.

The [SQLite operations guide](../deploy/sqlite/README.md) covers hosted storage. The shared directory and church workers upgrade SQLite files on open. The [worker guide](../deploy/church-store/README.md) explains schema history and restores. Development fixtures are local only and are excluded from the Lambda and Docker builds.

Run `yarn install --immutable`, `yarn lint:check`, `yarn tsc`, `yarn test`, `yarn test:sqlite` and `yarn build` from the API root with Node 24. No database server or AWS credentials are needed for those checks.
