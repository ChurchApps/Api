import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
mock.module("@churchapps/apihelper", { exports: { AwsHelper: { readParameter: mock.fn(async () => "") } } });

import type { GetParametersCommand } from "@aws-sdk/client-ssm";

const { readSsmParameters } = await import("../SsmParameters.js");

const names = ["/prod/a", "/prod/b"];

describe("readSsmParameters", () => {
  it("reads every name in one call and blanks the missing ones", async () => {
    const send = mock.fn(async (..._args: unknown[]): Promise<unknown> => ({ Parameters: [{ Name: "/prod/a", Value: "A" }] }));
    const result = await readSsmParameters(names, send, { baseDelayMs: 0 });
    assert.equal(send.mock.callCount(), 1);
    assert.deepEqual((send.mock.calls[0].arguments[0] as GetParametersCommand).input.Names, names);
    assert.deepEqual(result, { "/prod/a": "A", "/prod/b": "" });
  });

  it("retries a throttled call and then succeeds", async () => {
    const throttle = Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" });
    const send = mock.fn(async (..._args: unknown[]): Promise<unknown> => ({ Parameters: [{ Name: "/prod/a", Value: "A" }, { Name: "/prod/b", Value: "B" }] }));
    send.mock.mockImplementationOnce(async () => { throw throttle; }, 0);
    send.mock.mockImplementationOnce(async () => { throw throttle; }, 1);
    const result = await readSsmParameters(names, send, { baseDelayMs: 0 });
    assert.equal(send.mock.callCount(), 3);
    assert.deepEqual(result, { "/prod/a": "A", "/prod/b": "B" });
  });

  it("gives up after the configured attempts, logs the names, and returns blanks", async () => {
    const send = mock.fn(async (..._args: unknown[]): Promise<unknown> => { throw Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" }); });
    const log = mock.method(console, "error", () => {});
    const result = await readSsmParameters(names, send, { attempts: 3, baseDelayMs: 0 });
    assert.equal(send.mock.callCount(), 3);
    assert.deepEqual(result, { "/prod/a": "", "/prod/b": "" });
    assert.ok((log.mock.calls[0].arguments[0] as string).includes("/prod/a, /prod/b"));
    log.mock.restore();
  });

  it("falls back to one read per name when GetParameters is denied", async () => {
    const send = mock.fn(async (..._args: unknown[]): Promise<unknown> => { throw Object.assign(new Error("not authorized"), { name: "AccessDeniedException" }); });
    const readOne = mock.fn(async (name: string) => name.toUpperCase());
    const warn = mock.method(console, "warn", () => {});
    const result = await readSsmParameters(names, send, { baseDelayMs: 0, readOne });
    assert.equal(send.mock.callCount(), 1);
    assert.equal(readOne.mock.callCount(), 2);
    assert.deepEqual(result, { "/prod/a": "/PROD/A", "/prod/b": "/PROD/B" });
    warn.mock.restore();
  });

  it("makes no call when there is nothing to read", async () => {
    const send = mock.fn(async (..._args: unknown[]): Promise<unknown> => undefined);
    assert.deepEqual(await readSsmParameters([], send), {});
    assert.equal(send.mock.callCount(), 0);
  });
});
