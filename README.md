# Core APIs - Modular Monolith

[![License](https://img.shields.io/github/license/ChurchApps/Api?style=flat-square)](https://github.com/ChurchApps/Api/blob/main/LICENSE)
[![Stars](https://img.shields.io/github/stars/ChurchApps/Api?style=flat-square&color=yellow)](https://github.com/ChurchApps/Api/stargazers)
[![Last Commit](https://img.shields.io/github/last-commit/ChurchApps/Api?style=flat-square)](https://github.com/ChurchApps/Api/commits)
[![Sponsor](https://img.shields.io/badge/Sponsor-ea4aaa?style=flat-square&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/ChurchApps)

This is the consolidated Core APIs modular monolith for the church management system, migrated from 6 separate microservices. It powers the [B1](https://github.com/ChurchApps/B1Admin) family of free, open-source church software.

Local development, self-hosting, demo and production all use [SQLite storage](deploy/sqlite/README.md).

## Overview

The Core APIs combine the following modules into a single deployable monolith:
- **MembershipApi** - Authentication, users, churches, and permissions
- **AttendanceApi** - Attendance tracking and reporting  
- **ContentApi** - Content management, sermons, and media
- **GivingApi** - Donation processing and financial management
- **MessagingApi** - Real-time messaging and notifications
- **DoingApi** - Task automation and workflows

## Get a JWT for command-line tools

Run the standalone [ChurchApps JWT helper](tools/churchapps-jwt.mjs) with Node 20+ on the computer where you browse. No package install is needed.

```bash
JWT="$(node tools/churchapps-jwt.mjs groups:read)" || exit 1
printf 'Authorization: Bearer %s\n' "$JWT" | curl -fsS -H @- https://api.churchapps.org/membership/groups/my
unset JWT
```

Sign in to B1 Admin, check the church and permissions, and approve **ChurchApps CLI**.
The first run registers a public client and saves its ID in `~/.churchapps/cli-client-id`.
The browser returns a one-time code to `http://127.0.0.1:53682/callback`.
The helper exchanges it using PKCE and writes only the access JWT to stdout.
Use `--no-browser` to open the link printed on stderr yourself.

Choose [supported scopes](https://api.churchapps.org/.well-known/oauth-authorization-server) for your tool.
Use `--full-access` alone only if it needs all your permissions for that church.
Capture the JWT once and reuse it for requests until it expires. Run the helper again to sign in again.
Keep the token out of logs and shell history. The helper does not save access or refresh tokens.

## Self-host with SQLite

From a clean checkout, run `docker compose up --build -d --wait` and check [API health](http://localhost:8084/health). [Self-hosting instructions](docs/selfhost.md) cover direct Node startup, local storage, administrator access, backups and the optional Lessons service. Bible lookups use the public ChurchApps API. The installation contains no Bible text.

## Local development

For multiple sibling B1 clients, use the [local stack launcher](docs/local-stack.md) with isolated SQLite data and browser tests.

Use Node 24 and the repository's Yarn version. From a clean shell run

```sh
corepack enable
yarn install --immutable
yarn dev
```

The API starts at http://127.0.0.1:8084 and initializes private SQLite files under `.storage/development`. No AWS credentials or database service are needed. Keys are generated on first launch. Keep the entire directory together, including its keys. For persistent self-hosting, use the separate [self-hosted launcher](docs/selfhost.md).

To use the B1 browser fixtures, stop the server and run `yarn reset-demo` and then `yarn dev`. Sign in as `demo@b1.church` with password `password`. This creates three synthetic churches. Reset preserves previous development data in a timestamped sibling directory. The local seed includes no live payment or messaging credentials. Never expose the development server or these accounts publicly.

### Available scripts

```sh
yarn initdb           # Initialize or upgrade local development storage
yarn populateDemo     # Add sample data to an empty development directory
yarn reset-demo       # Preserve previous development data and seed fresh files
yarn test:sqlite      # Check client routes with a temporary server and synthetic data
yarn test             # Run the Node test suite, including SQLite repository checks
yarn lint:check
yarn tsc
yarn build
yarn build-layer
yarn deploy-package   # Render demo packaging locally
```

For browser automation run `node --import tsx tools/shared-trial/fixture-server.mjs 4511`. It serves disposable SQLite files on loopback and removes them when stopped. The local maintenance commands `yarn commons-up`, `yarn scheduled-tasks`, `yarn timer:30min` and `yarn timer:midnight` use the development directory. Stop the development process before running one. Set `COMMONS_CONTENT_REPO` to an already built local checkout to import your own Commons catalog.

### Tests

Tests use the built-in Node test runner. Put them in `__tests__/` folders next to the code (`src/**/__tests__/*.test.ts`) and import `describe`/`it`/`mock` from `node:test` and assertions from `node:assert/strict`. Mock with `mock.fn`, `mock.method` and `mock.module` (load the code under test with `await import()` after the `mock.module` calls). Shared helpers are in `src/__tests__/assertHelpers.ts`; `tests/run-node-tests.mjs` documents the conventions.

## Architecture

### Directory Structure

```
src/
├── modules/           # Individual API modules
│   ├── attendance/    # Attendance tracking
│   ├── content/       # Content management  
│   ├── doing/         # Task automation
│   ├── giving/        # Financial management
│   ├── membership/    # Authentication & users
│   └── messaging/     # Real-time messaging
├── shared/           # Shared infrastructure
│   ├── helpers/      # Utility classes
│   ├── infrastructure/ # Connection management
│   └── types/        # Shared type definitions
├── lambda/           # Lambda function handlers
├── app.ts           # Express application setup
└── index.ts         # Main entry point
```

### Module Isolation

Each module maintains:
- A typed database interface for each module
- Separate repository patterns
- Isolated business logic
- Clean module boundaries through index.ts exports

### Database Strategy

Each church has a file named for its immutable ID. Tenant tables carry the module prefix and enforce their church ID. The shared directory owns identities, church assignments, public routes and shared catalogs. API code obtains its scoped Kysely connection from the module. The worker translates the SQL dialect used by repositories and executes it on SQLite.

The directory migration sequence lives in [schema.mjs](tools/shared-trial/schema.mjs). Keep published baseline files unchanged. See [church schema upgrades](deploy/church-store/README.md) for tenant migrations and recovery.

## API Endpoints

The API provides endpoints for all modules under a unified structure:

- **Base URL**: `/api`
- **Health Check**: `/health`
- **API Documentation**: `/api`

## Deploying

Deploys run in GitHub Actions only: `Deploy Demo` on every push to `main`, `Deploy Prod` on a manual run. Each builds
(`yarn build`, `yarn build-layer`) and runs `node deploy/deploy.mjs deploy --stage <demo|Prod>`, which updates the
CloudFormation stack `api-<Stage>` from `deploy/template.json` through a change set. SQLite workers upgrade their files when opened. The SSM values the functions get as environment variables (listed under `Metadata.SsmParameters`
in the template, `/<demo|prod>/...`) are read during the deploy and passed as NoEcho stack parameters; they are never
printed. The change set is printed and checked first; anything other than Lambda code/config updates and the usual
Lambda version, layer version and API Gateway deployment rotation stops the job before it executes. After the update
the script compares every function's live configuration with the template (environment variables by name and hash).

- Preview: run the workflow manually with `plan` checked (works from any branch). It creates, prints and deletes the
  change set and shows how the live functions differ from the build; nothing changes.
- Roll back: every deploy logs `recorded release <id>` (the last 10 per stage are kept). Prod: run `Rollback Prod`
  (`releases_back`, default 1, or an exact `release_id`; check `plan` to preview). Demo: run `Deploy Demo` with
  `rollback_release` set. A rollback redeploys that release's template, code and layer; SSM values are read fresh.
- `yarn deploy-package` (or `node deploy/deploy.mjs package --stage Prod` after a build) writes the zips, the template
  and `.deploy/resolved-template.json` (every stage value filled in, SSM values as `<ssm:/path>`) without AWS access.

### Changing infrastructure (new function, timer, route, SSM variable)

There is no `serverless.yml` any more: edit `deploy/template.json` directly, copying an existing block.

- New function: add `<Name>LogGroup`, `<Name>LambdaFunction` (same `Code`, `Layers`, `Environment`, `VpcConfig`,
  `LoggingConfig` and `Role` pattern as the others) and `<Name>LambdaVersion` (`FunctionName: {Ref: <Name>LambdaFunction}`,
  `CodeSha256: {Ref: CodeSha256}`; the script appends the hash to the ID), plus a `<Name>LambdaFunctionQualifiedArn` output.
  Export the handler from `lambda.js`, and add the function to the runtime loop in the workflows' "Verify deployment" step.
- New timer: add `<Name>EventsRuleSchedule1` (`AWS::Events::Rule`) and `<Name>LambdaPermissionEventsRuleSchedule1`, as for
  `TimerWebhooks`.
- New SSM variable: add a NoEcho parameter `Ssm<Name>` and its `Metadata.SsmParameters` entry (path and default, used when
  the parameter doesn't exist), then reference it with `{"Ref": "Ssm<Name>"}` in each function's `Environment`.
- REST routes, authorizers and gateway responses (`AWS::ApiGateway::*`) redeploy the API stage automatically when changed.

Then run the stage's workflow with `plan` checked from your branch. The gate fails on the new resources and lists them;
check the printed changes are exactly what you meant, and after merging, deploy with `allow_changes` set to those entries,
comma-separated, as `[Add|Modify|Remove:]<ResourceType>:<LogicalId>` (for example
`Add:AWS::Lambda::Function:FooLambdaFunction,Add:AWS::Logs::LogGroup:FooLogGroup`). Only the listed changes pass, and an
entry that matches nothing fails the run. Demo deploys on merge, so the first demo deploy of such a change fails at the
gate (nothing is executed): rerun `Deploy Demo` manually from `main` with `allow_changes`, then `Deploy Prod` the same way.

## Lambda Functions

The monolith deploys as multiple Lambda functions:

1. **web** - HTTP API endpoints (REST API, 1024MB)
2. **mcpAuthorizer** - token pre-check for `/mcp` (256MB)
3. **socket** - WebSocket handling (1024MB)
4. **timer15Min** - Individual email notifications (256MB, every 30 min)
5. **timerMidnight** - Daily digest emails (256MB, daily at 5 AM UTC)
6. **timerScheduledTasks** - Scheduled tasks (256MB, daily at 5 AM UTC)
7. **timerWebhooks** - Webhook deliveries and scheduled pushes (256MB, every minute)
8. **migrate** - Compatibility check for the SQLite directory (512MB)
9. **sesFeedback** - SES bounce/complaint notifications from SNS (256MB)

## Development Guidelines

1. **Module Boundaries**: Keep modules isolated through proper exports
2. **Database Access**: Always use `RepositoryManager.getRepositories<T>(moduleName)`
3. **Environment Config**: Use `Environment` class, never direct config access
4. **Authentication**: Use shared `CustomAuthProvider` for all modules
5. **Multi-tenancy**: Always scope operations by `churchId`
6. **Permissions**: Check permissions via `au.checkAccess()` before business logic

## Troubleshooting

### Storage issues

Check directory permissions and available disk space. Only one API process can hold a local worker lock. A missing shared database or key file calls for recovery from a matching backup. Never initialize an empty directory over existing church files.

### Build Errors
- Run `yarn clean` and rebuild
- Check TypeScript compilation with `yarn tsc`
- Verify all dependencies are installed

### Lambda Layer Issues
- Rebuild layer with `yarn rebuild-layer`
- Check layer package.json has all production dependencies
- `node tools/build-layer-package.mjs --verify` checks the layer lockfile against the root one
