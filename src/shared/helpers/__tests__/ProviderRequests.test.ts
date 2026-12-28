import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { OpenAiClient } from "../OpenAiClient.js";
import { PayPalHelper } from "../PayPalHelper.js";
import { paymentOutcomeUnknown } from "../paymentOutcomeUnknown.js";

type Answer = (url: string, init: RequestInit) => Response | Promise<Response>;

function answer(...answers: Answer[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answers[Math.min(calls.length, answers.length) - 1](url, init);
  });
  return calls;
}
const token: Answer = () => Response.json({ access_token: "tok" });
const rejection = async (promise: Promise<unknown>) => promise.then(() => assert.fail("expected a rejection"), (e: unknown) => e as Error & { statusCode?: number; status?: number });

afterEach(() => mock.restoreAll());

describe("PayPalHelper.captureOrder", () => {
  it("captures the order once and returns PayPal's answer", async () => {
    const calls = answer(token, () => Response.json({ id: "O/1", status: "COMPLETED" }, { status: 201 }));
    assert.deepEqual(await PayPalHelper.captureOrder("id", "secret", "O/1"), { id: "O/1", status: "COMPLETED" });
    assert.equal(calls.length, 2);
    assert.match(calls[1].url, /\/v2\/checkout\/orders\/O%2F1\/capture$/);
    assert.equal(calls[1].init.method, "POST");
    assert.equal((calls[1].init.headers as Record<string, string>).Authorization, "Bearer tok");
  });

  it("reports a decline as a clear answer, with PayPal's text", async () => {
    answer(token, () => new Response("{\"name\":\"UNPROCESSABLE_ENTITY\"}", { status: 422 }));
    const error = await rejection(PayPalHelper.captureOrder("id", "secret", "O1"));
    assert.equal(error.statusCode, 422);
    assert.match(error.message, /UNPROCESSABLE_ENTITY/);
    assert.equal(paymentOutcomeUnknown(error), false);
  });

  it("reports a server error, a dropped connection and a timeout as unknown, and does not capture again", async () => {
    const failures: Answer[] = [
      () => new Response("", { status: 503 }),
      () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); },
      () => { throw new DOMException("timed out", "TimeoutError"); }
    ];
    for (const failure of failures) {
      const calls = answer(token, failure);
      assert.equal(paymentOutcomeUnknown(await rejection(PayPalHelper.captureOrder("id", "secret", "O1"))), true);
      assert.equal(calls.length, 2);
      mock.restoreAll();
    }
  });
});

describe("OpenAiClient", () => {
  const request = { model: "gpt-4", messages: [{ role: "user" as const, content: "hi" }] };
  const instantTimers = () => mock.method(globalThis, "setTimeout", (fn: () => void) => { queueMicrotask(fn); return 0; });

  it("retries a rate limit, then returns the message", async () => {
    instantTimers();
    const calls = answer(() => new Response("slow down", { status: 429 }), () => Response.json({ choices: [{ message: { content: "hello" } }] }));
    assert.equal(await new OpenAiClient("key").complete(request), "hello");
    assert.equal(calls.length, 2);
    assert.deepEqual(JSON.parse(calls[0].init.body as string), request);
  });

  it("gives up after two retries, and at once on a bad key", async () => {
    instantTimers();
    const busy = answer(() => new Response("", { status: 500 }));
    assert.equal((await rejection(new OpenAiClient("key").complete(request))).status, 500);
    assert.equal(busy.length, 3);
    mock.restoreAll();
    const refused = answer(() => new Response("bad key", { status: 401 }));
    assert.equal((await rejection(new OpenAiClient("key").complete(request))).status, 401);
    assert.equal(refused.length, 1);
  });
});
