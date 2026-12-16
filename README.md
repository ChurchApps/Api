# Core APIs - Modular Monolith

[![License](https://img.shields.io/github/license/ChurchApps/Api?style=flat-square)](https://github.com/ChurchApps/Api/blob/main/LICENSE)
[![Stars](https://img.shields.io/github/stars/ChurchApps/Api?style=flat-square&color=yellow)](https://github.com/ChurchApps/Api/stargazers)
[![Last Commit](https://img.shields.io/github/last-commit/ChurchApps/Api?style=flat-square)](https://github.com/ChurchApps/Api/commits)
[![Sponsor](https://img.shields.io/badge/Sponsor-ea4aaa?style=flat-square&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/ChurchApps)

This is the consolidated Core APIs modular monolith for the church management system, migrated from 6 separate microservices. It powers the [B1](https://github.com/ChurchApps/B1Admin) family of free, open-source church software.

Hosted production and demo use [SQLite storage](deploy/sqlite/README.md). The MySQL instructions below cover local development and legacy migration tests.

## Overview

The Core APIs combine the following modules into a single deployable monolith:
- **MembershipApi** - Authentication, users, churches, and permissions
- **AttendanceApi** - Attendance tracking and reporting  
- **ContentApi** - Content management, sermons, and media
- **GivingApi** - Donation processing and financial management
- **MessagingApi** - Real-time messaging and notifications
- **DoingApi** - Task automation and workflows

## Self-host with SQLite

From a clean checkout, run `docker compose up --build -d --wait` and check [API health](http://localhost:8084/health). [Self-hosting instructions](docs/selfhost.md) cover direct Node startup, local storage, administrator access, backups and the optional Lessons service. Bible lookups use the public ChurchApps API. The installation contains no Bible text.

## Quick Start

### Prerequisites
- Node.js 20.x or higher
- MySQL 8.0 or higher
- AWS CLI configured (for deployment)

### Local Development Setup

1. **Install Dependencies**
   ```bash
   npm install
   ```

2. **Environment Configuration**
   ```bash
   cp .env.sample .env
   # Edit .env with your database connection strings
   # Format: mysql://user:password@host:port/database
   ```

3. **Database Setup**
   ```bash
   # Configure database connection strings in .env:
   # MEMBERSHIP_DB_URL=mysql://root:password@localhost:3306/membership
   # ATTENDANCE_DB_URL=mysql://root:password@localhost:3306/attendance
   # etc.
   npm run initdb
   ```

4. **Start Development Server**
   ```bash
   npm run dev
   ```

The API will be available at: http://localhost:8084

### Available Scripts

```bash
# Development
npm run dev              # Start development server with hot reload
npm run initdb          # Initialize all module databases

# Building
npm run clean           # Clean dist directory
npm run lint            # Run TSLint with auto-fix
npm run tsc             # TypeScript compilation
npm run build           # Full build pipeline
npm run copy-assets     # Copy template assets

# Lambda Layers
npm run build-layer     # Build Lambda layer with dependencies
npm run rebuild-layer   # Clean and rebuild Lambda layer

# Deployment (deploys run in GitHub Actions; see "Deploying" below)
yarn deploy-package     # Build + zip + render the demo template into .deploy/ (no AWS access)

# Testing
yarn test               # Run all tests (node:test)
yarn test src/modules/attendance   # Only tests under a path
yarn test:watch         # Watch mode
yarn test:coverage      # With coverage
```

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
- Independent database connections
- Separate repository patterns
- Isolated business logic
- Clean module boundaries through index.ts exports

### Database Strategy

- Each module has its own MySQL database
- Connection pooling per module using EnhancedPoolHelper
- Shared connection management through ConnectionManager
- Multi-tenant architecture with churchId scoping

## API Endpoints

The API provides endpoints for all modules under a unified structure:

- **Base URL**: `/api`
- **Health Check**: `/health`
- **API Documentation**: `/api`

Module-specific endpoints will be documented during migration.

## Environment Configuration

### Local Development (.env)
- Uses local MySQL databases
- Local file storage
- Debug logging enabled
- WebSocket server on port 8087

### Production
- AWS RDS for databases
- S3 for file storage
- CloudWatch logging
- AWS API Gateway for WebSocket

## Deploying

Deploys run in GitHub Actions only: `Deploy Demo` on every push to `main`, `Deploy Prod` on a manual run. Each builds
(`yarn build`, `yarn build-layer`) and runs `node deploy/deploy.mjs deploy --stage <demo|Prod>`, which updates the
CloudFormation stack `api-<Stage>` from `deploy/template.json` through a change set, then the workflow invokes the
`migrate` function. The SSM values the functions get as environment variables (listed under `Metadata.SsmParameters`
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
8. **migrate** - Database migrations, invoked by the deploy workflows (512MB)
9. **sesFeedback** - SES bounce/complaint notifications from SNS (256MB)

## Migration Status

This is the initial project structure. Module migration will happen in phases:

- ✅ **Phase 1**: Core infrastructure setup (COMPLETE)
- ⏳ **Phase 2**: Module migration (IN PROGRESS)
  - [ ] MembershipApi
  - [ ] AttendanceApi  
  - [ ] ContentApi
  - [ ] GivingApi
  - [ ] DoingApi
  - [ ] MessagingApi
- ⏳ **Phase 3**: Integration testing
- ⏳ **Phase 4**: Deployment preparation

## Development Guidelines

1. **Module Boundaries**: Keep modules isolated through proper exports
2. **Database Access**: Always use `RepositoryManager.getRepositories<T>(moduleName)`
3. **Environment Config**: Use `Environment` class, never direct config access
4. **Authentication**: Use shared `CustomAuthProvider` for all modules
5. **Multi-tenancy**: Always scope operations by `churchId`
6. **Permissions**: Check permissions via `au.checkAccess()` before business logic

## Troubleshooting

### Database Connection Issues
- Verify database exists and credentials are correct in .env
- Check that MySQL service is running
- Ensure user has proper permissions

### Build Errors
- Run `npm run clean` and rebuild
- Check TypeScript compilation with `npm run tsc`
- Verify all dependencies are installed

### Lambda Layer Issues
- Rebuild layer with `npm run rebuild-layer`
- Check layer package.json has all production dependencies
- `node tools/build-layer-package.mjs --verify` checks the layer lockfile against the root one

## Support

For issues during migration or development, refer to:
- Migration plan documentation in `MIGRATION_PLAN.md`
- Technical analysis in `TECHNICAL_ANALYSIS.md`
- Implementation guide in `IMPLEMENTATION_GUIDE.md`