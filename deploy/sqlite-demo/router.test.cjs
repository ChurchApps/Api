const { test } = require("node:test");
const assert = require("node:assert/strict");
const { handler } = require("./router.cjs");

const churchId = "LAB00000001";
const event = {
  headers: { "x-lab-church-id": churchId, authorization: "do not forward", cookie: "do not forward" },
  requestContext: {
    authorizer: { iam: { userArn: "arn:aws:iam::000000000000:user/demo" } },
    http: { method: "GET", path: "/attendance/services" },
  },
};
test("denies unauthenticated calls, unrelated churches and unrecognized routes before dispatch", async (t) => {
  const calls = t.mock.method(globalThis, "fetch", () => {
    throw Error("unexpected dispatch");
  });
  assert.equal((await handler({})).statusCode, 403);
  assert.equal((await handler({ ...event, headers: { "x-lab-church-id": "other" } })).statusCode, 404);
  assert.equal(
    (
      await handler({
        ...event,
        requestContext: { ...event.requestContext, http: { method: "POST", path: "/attendance/services" } },
      })
    ).statusCode,
    404,
  );
  assert.equal(calls.mock.callCount(), 0);
});
test("forwards a signed request exactly once to the fixed worker without copying client credentials", async (t) => {
  process.env.WORKER_IP = "10.93.0.35";
  const payload = { churchId, engine: "sqlite", services: [{ name: "test" }] };
  const calls = t.mock.method(globalThis, "fetch", async () =>
    Response.json(payload, { status: 201, headers: { "x-lab-boot": "boot" } }),
  );
  const body = JSON.stringify({ name: "test" });
  const result = await handler({
    ...event,
    body,
    requestContext: { ...event.requestContext, http: { ...event.requestContext.http, method: "PUT" } },
  });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(JSON.parse(result.body), payload);
  assert.equal(result.headers["x-lab-boot"], "boot");
  assert.equal(calls.mock.callCount(), 1);
  const [target, options] = calls.mock.calls[0].arguments;
  assert.equal(target, "http://10.93.0.35:8080/attendance/services");
  assert.deepEqual(options.headers, { "content-type": "application/json", "x-lab-church-id": churchId });
  assert.equal(options.method, "PUT");
  assert.equal(options.body, body);
});
test("rejects the wrong church and fails closed on worker outage", async (t) => {
  const calls = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ churchId: "other", engine: "sqlite" }, { headers: { "x-lab-boot": "boot" } }),
  );
  assert.equal((await handler(event)).statusCode, 502);
  calls.mock.mockImplementation(async () => {
    throw new Error("offline");
  });
  assert.equal((await handler(event)).statusCode, 503);
  assert.equal(calls.mock.callCount(), 2);
});
