// Runs every test file (src/**/*.{test,spec}.ts) under node:test.
//
//   yarn test                                       all tests
//   yarn test src/modules/attendance                only files under the given paths (files or dirs)
//   yarn test --test-name-pattern="checkin"         other flags go straight to `node --test` (use the --flag=value form)
//   yarn test:watch / yarn test:coverage            --watch / --experimental-test-coverage
//
// Writing tests:
// - Test files live next to the code in __tests__/ folders (*.test.ts). tsc skips them, so run eslint on them.
// - describe/it/before*/after*/mock come from "node:test"; assertions from "node:assert/strict".
// - Shared helpers: src/__tests__/assertHelpers.ts (callArgs, assertCalledWith, assertCalledWithMatching, objectContains,
//   assertObjectContains, assertContainsEqual). Add only generic helpers there; prefer local code.
//   For a one-level partial match use objectContains, not assert.partialDeepStrictEqual (it treats nested arrays as subsets).
// - Mock a module with mock.module("<path>.js", { exports: { ... } }) (never namedExports/defaultExport), then load the code
//   under test with `await import()`. Specifiers need the ".js" suffix. Export every name the loaded code imports.
//   `import x from "axios"` needs exports: { default: {...} }. Use `import type` for type-only imports.
// - To keep part of a real module: register the other mocks, `await import()` the real module, then spread it into mock.module.
// - mock.fn() for stubs; mock.method(obj, "name", impl) to spy; fn.mock.mockImplementation(Once)(async () => x) for results;
//   fn.mock.resetCalls() to clear calls; fn.mock.calls[i].arguments[j] to read them. To reset a shared stub, recreate the
//   mock.fn in beforeEach.
// - mock.restoreAll() also undoes mock.module() (unlike Jest's restoreAllMocks), so restore individual spies instead
//   (keep the mock.method result and call .mock.restore()).
// - Fake timers: mock.timers.enable({ apis: [...], now }), mock.timers.setTime(), mock.timers.reset().
// - Table tests: a for loop producing one it() per case. __dirname → import.meta.dirname.
// - src/test-setup.node.ts only sets ENVIRONMENT/NODE_ENV=test. There is no global "stripe" mock: a test that loads stripe
//   mocks it itself with mock.module("stripe", ...). Tests that touch a real DB must close their pool in `after`.
import { spawnSync } from "node:child_process";
import { globSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const filters = args.filter(a => !a.startsWith("-")).map(a => path.relative(root, path.resolve(a)));
const flags = args.filter(a => a.startsWith("-"));

const files = globSync("src/**/*.{test,spec}.ts", { cwd: root })
  .filter(f => filters.length === 0 || filters.some(p => f === p || f.startsWith(p + path.sep)))
  .sort();
if (files.length === 0) {
  console.error("No node:test files matched.");
  process.exit(1);
}

const result = spawnSync(process.execPath, [
  "--import", "tsx",
  "--import", "./src/test-setup.node.ts",
  "--experimental-test-module-mocks",
  "--disable-warning=ExperimentalWarning",
  "--test",
  ...flags,
  ...files
], { cwd: root, stdio: "inherit" });
process.exit(result.status ?? 1);
