// Jest's asymmetric matchers (expect.objectContaining, expect.anything, ...) for the commons node:test suites.
// An expected value may hold Matchers at any depth; everything else is compared with isDeepStrictEqual.
import assert from "node:assert/strict";
import type { Mock } from "node:test";
import { isDeepStrictEqual } from "node:util";

export class Matcher {
  constructor(readonly description: string, readonly test: (actual: unknown) => boolean) {}
  toJSON() { return this.description; }
}

const hasMatcher = (v: unknown): boolean => v instanceof Matcher || (typeof v === "object" && v !== null && Object.values(v).some(hasMatcher));

// Deep equality where Matchers stand in for the values they accept.
export function matches(actual: unknown, expected: unknown): boolean {
  if (expected instanceof Matcher) return expected.test(actual);
  if (!hasMatcher(expected)) return isDeepStrictEqual(actual, expected);
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((e, i) => matches(actual[i], e));
  if (typeof actual !== "object" || actual === null || Array.isArray(actual)) return false;
  const a = actual as Record<string, unknown>;
  const e = expected as Record<string, unknown>;
  return isDeepStrictEqual(Object.keys(a).sort(), Object.keys(e).sort()) && Object.keys(e).every((k) => matches(a[k], e[k]));
}

export const anything = () => new Matcher("anything()", (v) => v !== null && v !== undefined);
export const any = (ctor: unknown) => new Matcher(`any(${(ctor as { name: string }).name})`, (v) => {
  if (ctor === String) return typeof v === "string" || v instanceof String;
  if (ctor === Number) return typeof v === "number" || v instanceof Number;
  if (ctor === Boolean) return typeof v === "boolean" || v instanceof Boolean;
  if (ctor === Function) return typeof v === "function";
  if (ctor === Object) return typeof v === "object" && v !== null;
  return v instanceof (ctor as new (...args: unknown[]) => unknown);
});
// One level, like Jest: every key of `expected` is present in `actual` and matches.
export const objectContaining = (expected: object) => new Matcher(`objectContaining(${JSON.stringify(expected)})`, (v) =>
  typeof v === "object" && v !== null && Object.entries(expected).every(([k, e]) => k in v && matches((v as Record<string, unknown>)[k], e)));
export const arrayContaining = (expected: unknown[]) => new Matcher(`arrayContaining(${JSON.stringify(expected)})`, (v) =>
  Array.isArray(v) && expected.every((e) => v.some((a) => matches(a, e))));
export const stringContaining = (s: string) => new Matcher(`stringContaining(${JSON.stringify(s)})`, (v) => typeof v === "string" && v.includes(s));
export const stringMatching = (re: RegExp) => new Matcher(`stringMatching(${re})`, (v) => typeof v === "string" && re.test(v));
export const not = { objectContaining: (expected: object) => { const m = objectContaining(expected); return new Matcher(`not.${m.description}`, (v) => !m.test(v)); } };

interface CallLog { mock: { calls: { arguments: unknown[] }[] } }
const argLists = (fn: CallLog) => fn.mock.calls.map((c) => c.arguments);
const show = (v: unknown) => JSON.stringify(v);

export function assertMatches(actual: unknown, expected: unknown) {
  assert.ok(matches(actual, expected), `expected ${show(actual)} to match ${show(expected)}`);
}

export const calledWith = (fn: CallLog, ...expected: unknown[]) => argLists(fn).some((args) => matches(args, expected));

// toHaveBeenCalledWith with matchers in the expected arguments.
export function assertCalledWithArgs(fn: CallLog, ...expected: unknown[]) {
  assert.ok(calledWith(fn, ...expected), `expected a call with ${show(expected)}, got ${show(argLists(fn))}`);
}

// toHaveBeenLastCalledWith.
export function assertLastCalledWith(fn: CallLog, ...expected: unknown[]) {
  const last = argLists(fn).at(-1);
  assert.ok(last !== undefined && matches(last, expected), `expected the last call to be ${show(expected)}, got ${show(last)}`);
}

// toContainEqual, matcher-aware.
export const containsEqual = (items: readonly unknown[], expected: unknown) => items.some((i) => matches(i, expected));

// A module-mock member typed as a node:test mock (Jest's `x as jest.Mock`).
export const asMock = (fn: unknown) => fn as Mock<(...args: unknown[]) => unknown>;

// Jest's chained mockXxxOnce(a).mockXxxOnce(b): node:test queues a once-implementation per call index.
export function onceEach(fn: unknown, ...impls: ((...args: unknown[]) => unknown)[]) {
  const m = asMock(fn).mock;
  const n = m.callCount();
  impls.forEach((impl, i) => m.mockImplementationOnce(impl, n + i));
}

// jest.clearAllMocks for the module mocks a suite registered.
export const clearCalls = (...fns: unknown[]) => fns.forEach((fn) => asMock(fn).mock.resetCalls());

// jest.clearAllMocks for every mock.fn inside the given module-mock export objects (searched through nested objects).
export function clearMocksIn(...roots: unknown[]) {
  const seen = new Set<unknown>();
  const walk = (v: unknown) => {
    if (v === null || seen.has(v)) return;
    seen.add(v);
    if (typeof v === "function") { if ((v as { mock?: unknown }).mock) asMock(v).mock.resetCalls(); } else if (typeof v === "object") Object.values(v).forEach(walk);
  };
  roots.forEach(walk);
}
