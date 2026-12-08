// node:test counterpart of src/test-setup.ts, loaded with --import in every test process by tests/run-node-tests.mjs.
//
// Only the env vars are ported. Under Jest the Environment.init("test") / KyselyPool.destroyAll() hooks always threw
// (ESM-only code in a CommonJS bootstrap) and were swallowed, so no Jest suite ever ran with them; running them here
// would just add ~9s of AWS SSM retries per file. Jest's global jest.mock("stripe") is not ported either: a test that
// loads stripe must mock it itself with mock.module("stripe", ...).
process.env.ENVIRONMENT = "test";
process.env.NODE_ENV = "test";
