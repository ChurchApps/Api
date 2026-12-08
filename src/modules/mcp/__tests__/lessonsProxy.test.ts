import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock, type Mock } from "node:test";
import type express from "express";
import jwt from "jsonwebtoken";
import type { McpPrincipal } from "../lessonsProxy.js";
import { assertObjectContains } from "../../../__tests__/assertHelpers.js";

mock.module("../../../shared/helpers/Environment.js", { exports: { Environment: { jwtSecret: "test-secret", lessonsApi: "https://api.lessons.test/" } } });

const { forwardToLessons, isLessonsPath, signLessonsJwt } = await import("../lessonsProxy.js");
const { makeApiCallHandler } = await import("../tools/apiCall.js");
const { setExpressApp } = await import("../internalDispatch.js");
const { getRouteInventory } = await import("../RouteInventory.js");

const principal: McpPrincipal = {
  id: "user1",
  churchId: "church1",
  personId: "person1",
  email: "kari@example.org",
  permissions: ["LessonsApi_Schedules__Edit"],
  groupIds: ["g1"],
  leaderGroupIds: []
};

describe("MCP lessons proxy", () => {
  const realFetch = global.fetch;
  let fetchMock: Mock<(url: string | URL, init?: RequestInit) => Promise<Response>>;

  beforeEach(() => {
    fetchMock = mock.fn(async (_url: string | URL, _init?: RequestInit) => new Response(JSON.stringify([{ id: "c1" }]), { status: 200 }));
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = realFetch;
  });

  for (const [path, expected] of [
    ["/lessons/classrooms", true],
    ["/Lessons/classrooms", true],
    ["/lessons", true],
    ["/lessonsfake/x", false],
    ["/content/lessons", false]
  ] as const) {
    it(`isLessonsPath(${path}) is ${expected}`, () => {
      assert.equal(isLessonsPath(path), expected);
    });
  }

  it("signs a short-lived JWT carrying the resolved principal", () => {
    const decoded = jwt.verify(signLessonsJwt(principal), "test-secret") as jwt.JwtPayload;
    assertObjectContains(decoded, { id: "user1", churchId: "church1", personId: "person1", permissions: ["LessonsApi_Schedules__Edit"] });
    assert.equal(decoded.exp - decoded.iat, 15 * 60);
  });

  it("strips the /lessons prefix and forwards query, body and auth", async () => {
    const result = await forwardToLessons({ method: "POST", path: "/lessons/schedules", query: { a: 1, b: ["x", "y"] }, body: [{ id: "s1" }], principal });
    const [url, init] = fetchMock.mock.calls[0].arguments;
    assert.equal(String(url), "https://api.lessons.test/schedules?a=1&b=x&b=y");
    assert.equal(init.method, "POST");
    assert.equal(init.body, JSON.stringify([{ id: "s1" }]));
    const token = (init.headers as Record<string, string>).Authorization.replace("Bearer ", "");
    assert.equal((jwt.verify(token, "test-secret") as jwt.JwtPayload).churchId, "church1");
    assert.deepEqual(result, { status: 200, body: [{ id: "c1" }], truncated: false });
  });

  it("stays on the lessons host whatever the path", async () => {
    await forwardToLessons({ method: "GET", path: "/lessons//evil.example/x", principal });
    assert.equal(new URL(String(fetchMock.mock.calls[0].arguments[0])).host, "api.lessons.test");
  });

  it("truncates bodies over 64 KB", async () => {
    fetchMock.mock.mockImplementationOnce(async () => new Response("x".repeat(70 * 1024), { status: 200 }));
    const result = await forwardToLessons({ method: "GET", path: "/lessons/classrooms", principal });
    assert.equal(result.truncated, true);
    assert.equal((result.body as string).length, 64 * 1024);
  });

  it("api_call sends /lessons paths to LessonsApi, not the in-process app", async () => {
    const inProcess = mock.fn((_req: express.Request, res: express.Response) => res.json({}));
    const inProcessHandler: (req: express.Request, res: express.Response) => express.Response = inProcess;
    setExpressApp(inProcessHandler as express.Application);
    const handler = makeApiCallHandler(() => "Bearer cak_x.y", () => "", () => principal);
    const result = await handler({ method: "GET", path: "/lessons/classrooms" });
    assert.equal(inProcess.mock.callCount(), 0);
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.equal(result.isError, false);
  });

  it("api_call refuses /lessons paths when the session has no user", async () => {
    const handler = makeApiCallHandler(() => "Bearer x");
    const result = await handler({ method: "GET", path: "/lessons/classrooms" });
    assert.equal(result.isError, true);
    assert.equal(fetchMock.mock.callCount(), 0);
  });

  it("api_call does not leak forward errors", async () => {
    fetchMock.mock.mockImplementationOnce(async () => { throw new Error("connect ECONNREFUSED 10.0.0.5"); });
    const consoleError = mock.method(console, "error", () => {});
    const handler = makeApiCallHandler(() => "Bearer x", () => "", () => principal);
    const result = await handler({ method: "GET", path: "/lessons/classrooms" });
    assert.equal(result.isError, true);
    assert.ok(!result.content[0].text.includes("10.0.0.5"));
    consoleError.mock.restore();
  });

  it("lists LessonsApi routes in the inventory", () => {
    const paths = getRouteInventory().map((r) => r.method + " " + r.path);
    assert.ok(paths.includes("GET /lessons/classrooms"));
    assert.ok(paths.includes("POST /lessons/schedules"));
  });
});
