import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

// The bits of a node:test mock.fn()/mock.method() these helpers read.
interface CallLog { mock: { calls: { arguments: unknown[] }[] } }

// Each call's argument list.
export const callArgs = (fn: CallLog) => fn.mock.calls.map(c => c.arguments);

// Passes if any call's arguments deep-equal `expected`.
export function assertCalledWith(fn: CallLog, ...expected: unknown[]) {
  const calls = callArgs(fn);
  assert.ok(calls.some(args => isDeepStrictEqual(args, expected)), `expected a call with ${JSON.stringify(expected)}, got ${JSON.stringify(calls)}`);
}

// Passes if an item of `items` deep-equals `expected`.
export function assertContainsEqual(items: readonly unknown[], expected: unknown) {
  assert.ok(items.some(i => isDeepStrictEqual(i, expected)), `expected ${JSON.stringify(items)} to contain ${JSON.stringify(expected)}`);
}

// Jest's objectContaining/toMatchObject for one level: `actual` has every key of `expected`, each deep-equal (arrays compared whole).
// Not assert.partialDeepStrictEqual, which also treats nested arrays and objects as subsets.
export function objectContains(actual: unknown, expected: object) {
  return typeof actual === "object" && actual !== null && Object.entries(expected).every(([k, v]) => isDeepStrictEqual((actual as Record<string, unknown>)[k], v));
}

export function assertObjectContains(actual: unknown, expected: object) {
  assert.ok(objectContains(actual, expected), `expected ${JSON.stringify(actual)} to contain ${JSON.stringify(expected)}`);
}

// toHaveBeenCalledWith(expect.objectContaining(expected)): some call with one argument that contains `expected`.
export function assertCalledWithMatching(fn: CallLog, expected: object) {
  const calls = callArgs(fn);
  assert.ok(calls.some(args => args.length === 1 && objectContains(args[0], expected)), `expected a call containing ${JSON.stringify(expected)}, got ${JSON.stringify(calls)}`);
}
