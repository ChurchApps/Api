// Runs the node:test suites for the directories listed in tests/node-test-modules.json.
// Jest skips those same directories (jest.config.cjs reads the list), so each test runs under exactly one runner.
//
//   yarn test:node                                  all listed directories
//   yarn test:node src/modules/attendance           only files under the given paths (files or dirs)
//   yarn test:node --test-name-pattern="checkin"   other flags go straight to `node --test`
//
// Conventions for converting a module (the PR touches only its test files plus its line in the list):
// - Add the module's directory to tests/node-test-modules.json (sorted; on a rebase conflict keep both sides' entries).
// - Test files stay where they are (*.test.ts / *.spec.ts under a listed directory). Same test names, same assertions.
// - describe/it/before*/after*/mock come from "node:test"; assertions from "node:assert/strict".
// - Shared helpers: src/__tests__/assertHelpers.ts (callArgs, assertCalledWith, assertCalledWithMatching, objectContains,
//   assertObjectContains, assertContainsEqual). Add only generic helpers there; prefer local code.
// - jest.mock(p, f) → mock.module("<p>.js", { exports: { ... } }) (never namedExports/defaultExport), then load the code
//   under test with `await import()`. Specifiers need the ".js" suffix. Export every name the loaded code imports.
//   `import x from "axios"` needs exports: { default: {...} }. Use `import type` for type-only imports.
// - jest.requireActual → register the other mocks, `await import()` the real module, then pass it into mock.module.
// - jest.fn → mock.fn; spyOn → mock.method(obj, "name", impl); mockResolvedValue(Once) → fn.mock.mockImplementation(Once)
//   (async () => x); mockClear → fn.mock.resetCalls(); mock.calls[i][j] → fn.mock.calls[i].arguments[j];
//   mockReset → recreate the mock.fn in beforeEach.
// - Fake timers → mock.timers.enable({ apis: [...], now }), setSystemTime → mock.timers.setTime, useRealTimers → reset().
// - it.each/describe.each → a for loop producing the same names.
// - __dirname → import.meta.dirname.
// - src/test-setup.node.ts replaces src/test-setup.ts: it only sets ENVIRONMENT/NODE_ENV=test (see that file for why).
//   Unlike Jest there is no global "stripe" auto-mock.
import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const dirs = JSON.parse(readFileSync(path.join(root, "tests/node-test-modules.json"), "utf8"));
const args = process.argv.slice(2);
const filters = args.filter(a => !a.startsWith("-")).map(a => path.relative(root, path.resolve(a)));
const flags = args.filter(a => a.startsWith("-"));

const files = dirs
  .flatMap(dir => globSync(`${dir}/**/*.{test,spec}.ts`, { cwd: root }))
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
