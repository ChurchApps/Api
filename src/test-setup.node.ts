// Test setup, loaded with --import in every test process by tests/run-node-tests.mjs.
//
// Only sets the env vars. It does not call Environment.init("test") (that would add ~9s of AWS SSM retries per file), and
// there is no global "stripe" mock: a test that loads stripe mocks it itself with mock.module("stripe", ...).
process.env.ENVIRONMENT = "test";
process.env.NODE_ENV = "test";
