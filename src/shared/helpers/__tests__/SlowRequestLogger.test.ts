import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it, mock, type Mock } from "node:test";
import express from "express";
import { AddressInfo } from "net";
import { Server } from "http";
import { slowRequestLogger } from "../SlowRequestLogger";

describe("slowRequestLogger", () => {
  let server: Server;
  let baseUrl: string;
  let logSpy: Mock<typeof console.log>;

  before(async () => {
    const app = express();
    app.use(slowRequestLogger);
    const router = express.Router();
    router.get("/people/:id", (_req, res) => { setTimeout(() => res.json({ ok: true }), 60); });
    router.get("/fast/:id", (_req, res) => { res.json({ ok: true }); });
    app.use("/membership", router);
    await new Promise<void>((resolve) => { server = app.listen(0, resolve); });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    process.env.SLOW_REQUEST_MS = "50";
    logSpy = mock.method(console, "log", () => {});
  });

  afterEach(() => {
    logSpy.mock.restore();
    delete process.env.SLOW_REQUEST_MS;
  });

  const slowLines = () => logSpy.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.startsWith("SLOW "));

  const waitForFinish = () => new Promise((resolve) => setImmediate(resolve));

  it("logs one line with the route pattern for a slow request", async () => {
    await fetch(`${baseUrl}/membership/people/PER123abc?search=secret`);
    await waitForFinish();
    const lines = slowLines();
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^SLOW GET \/membership\/people\/:id 200 \d+ms$/);
  });

  it("never logs the concrete id or the query string", async () => {
    await fetch(`${baseUrl}/membership/people/PER123abc?search=secret`);
    await waitForFinish();
    const all = logSpy.mock.calls.flatMap((c) => c.arguments).map(String).join("\n");
    assert.ok(!all.includes("PER123abc"));
    assert.ok(!all.includes("secret"));
  });

  it("logs nothing for a fast request", async () => {
    process.env.SLOW_REQUEST_MS = "5000";
    await fetch(`${baseUrl}/membership/fast/PER123abc`);
    await fetch(`${baseUrl}/membership/people/PER123abc`);
    await waitForFinish();
    assert.equal(slowLines().length, 0);
  });

  it("uses a placeholder for requests that match no route", async () => {
    process.env.SLOW_REQUEST_MS = "1";
    const app = express();
    app.use(slowRequestLogger);
    app.use((_req, res) => { setTimeout(() => res.status(404).end(), 5); });
    const s: Server = await new Promise((resolve) => { const x = app.listen(0, () => resolve(x)); });
    await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/nope/PER123abc`);
    await waitForFinish();
    await new Promise((resolve) => s.close(resolve));
    // toEqual([expect.stringMatching(...)]): exactly one line, matching.
    const lines = slowLines();
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^SLOW GET <unmatched> 404 \d+ms$/);
  });
});

it("tags only the registered template before a timeout and cancels on close and finish", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const warn = t.mock.method(console, "warn", () => {});
  const run = () => {
    const req = { method: "GET", baseUrl: "/private", url: "/private/id?key=secret", route: { path: "/:id" } };
    const res = new EventEmitter();
    slowRequestLogger(req as express.Request, res as express.Response, () => {});
    return res;
  };
  run().emit("close");
  run().emit("finish");
  run();
  t.mock.timers.tick(14999);
  assert.equal(warn.mock.callCount(), 0);
  t.mock.timers.tick(1);
  const tag = createHash("sha256").update("GET /:id").digest("hex").slice(0, 16);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [["SLOW_PENDING " + tag]]);
});
