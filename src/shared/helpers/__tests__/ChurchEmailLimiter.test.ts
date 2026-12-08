import assert from "node:assert/strict";
import { describe, it, mock, type Mock } from "node:test";
import type { SNSEvent } from "aws-lambda";
import type { Church } from "../../../modules/membership/models/index.js";
import { assertCalledWithMatching, assertObjectContains, callArgs } from "../../../__tests__/assertHelpers.js";

const getRepos = mock.fn<() => Promise<unknown>>();
mock.module("../../infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos } } });

const { ChurchEmailLimiter } = await import("../ChurchEmailLimiter.js");
const { handleSesFeedback, parseFeedback } = await import("../../../lambda/ses-feedback-handler.js");

interface Opts {
  church?: Partial<Church> | null;
  sent?: number;
  sentWeek?: number;
  best?: Record<string, number>;
  complaints?: number;
  bounces?: number;
}

type AnyMock = Mock<(...args: never[]) => unknown>;

function setup(o: Opts) {
  const repos: { church: { loadById: AnyMock }; deliveryLog: Record<string, AnyMock> } = {
    church: { loadById: mock.fn(async (id: string) => (id === "archived" ? { id, archivedDate: new Date() } : o.church === undefined ? { id, emailApprovedDate: new Date() } : o.church)) },
    deliveryLog: {
      countChurchEmailsSince: mock.fn(async (_id: string, since: Date) => (Date.now() - since.getTime() > 2 * 86400000 ? (o.sentWeek ?? 0) : (o.sent ?? 0))),
      bestChurchEmailDay: mock.fn(async (id: string) => o.best?.[id] ?? 0),
      countByMethodSince: mock.fn(async (_id: string, method: string) => (method === "sesComplaint" ? (o.complaints ?? 0) : (o.bounces ?? 0))),
      createMany: mock.fn(async (rows: Record<string, unknown>[]) => rows.map((r, i) => ({ ...r, id: "r" + i }))),
      deleteIds: mock.fn(async () => undefined)
    }
  };
  getRepos.mock.mockImplementation(async () => repos);
  return repos;
}

describe("ChurchEmailLimiter.remaining", () => {
  it("blocks archived and missing churches", async () => {
    setup({ church: { id: "c1", archivedDate: new Date() } });
    assert.equal(await ChurchEmailLimiter.remaining("c1"), 0);
    setup({ church: null });
    assert.equal(await ChurchEmailLimiter.remaining("c1"), 0);
  });

  it("gives a church with history twice its best day, capped at 2000", async () => {
    setup({ best: { c1: 141 }, sent: 100 });
    assert.equal(await ChurchEmailLimiter.remaining("c1"), 182);
    setup({ best: { c1: 5000 } });
    assert.equal(await ChurchEmailLimiter.remaining("c1"), 2000);
  });

  it("sends nothing until a server admin approves the church", async () => {
    setup({ church: { id: "c1" } });
    assert.deepEqual(await ChurchEmailLimiter.status("c1"), { approved: false, paused: false, remaining: 0 });
    assert.equal(await ChurchEmailLimiter.reserve("c1", "email", [{ address: "a@x.com" }]), null);
  });

  it("gives an approved church without history the starter allowance", async () => {
    setup({});
    assert.deepEqual(await ChurchEmailLimiter.status("c1"), { approved: true, paused: false, remaining: 150 });
    setup({ best: { c1: 40 }, sent: 30 });
    assert.equal(await ChurchEmailLimiter.remaining("c1"), 120);
  });

  it("pauses a church generating complaints or hard bounces", async () => {
    setup({ best: { c1: 500 }, sentWeek: 400, complaints: 2 });
    assert.deepEqual(await ChurchEmailLimiter.status("c1"), { approved: true, paused: true, remaining: 0 });
    setup({ best: { c1: 500 }, sentWeek: 2000, complaints: 2 });
    assert.equal(await ChurchEmailLimiter.remaining("c1"), 1000);
    setup({ best: { c1: 500 }, sentWeek: 150, bounces: 10 });
    assert.equal(await ChurchEmailLimiter.remaining("c1"), 0);
  });
});

describe("ChurchEmailLimiter.reserve", () => {
  const recipients = (n: number) => Array.from({ length: n }, (_, i) => ({ address: `p${i}@x.com`, personId: "p" + i }));

  it("records rows before sending and returns their ids", async () => {
    const repos = setup({});
    assert.deepEqual(await ChurchEmailLimiter.reserve("c1", "email", recipients(2)), ["r0", "r1"]);
    assertObjectContains((callArgs(repos.deliveryLog.createMany)[0][0] as Record<string, unknown>[])[0], { churchId: "c1", contentType: "email", deliveryMethod: "email", deliveryAddress: "p0@x.com" });
    assert.equal(repos.deliveryLog.deleteIds.mock.callCount(), 0);
  });

  it("refuses up front when the batch exceeds the allowance", async () => {
    const repos = setup({ sent: 149 });
    assert.equal(await ChurchEmailLimiter.reserve("c1", "email", recipients(2)), null);
    assert.equal(repos.deliveryLog.createMany.mock.callCount(), 0);
  });

  it("backs out when a concurrent send pushed the church over after the rows went in", async () => {
    const repos = setup({ sent: 100 });
    repos.deliveryLog.createMany.mock.mockImplementation(async (rows: Record<string, unknown>[]) => {
      repos.deliveryLog.countChurchEmailsSince.mock.mockImplementation(async () => 100 + rows.length + 40);
      return rows.map((r, i) => ({ ...r, id: "r" + i }));
    });
    assert.equal(await ChurchEmailLimiter.reserve("c1", "email", recipients(20)), null);
    // toHaveBeenCalledWith("c1", expect.arrayContaining(["r0", "r19"]))
    assert.ok(callArgs(repos.deliveryLog.deleteIds).some((args) => args.length === 2 && args[0] === "c1" && Array.isArray(args[1]) && ["r0", "r19"].every((id) => (args[1] as unknown[]).includes(id))));
  });
});

describe("parseFeedback", () => {
  it("reads complaints and permanent bounces, ignores transient bounces", () => {
    assert.deepEqual(parseFeedback({ notificationType: "Complaint", complaint: { complainedRecipients: [{ emailAddress: "a@x.com" }], complaintFeedbackType: "abuse" } }),
      { method: "sesComplaint", addresses: ["a@x.com"], detail: "abuse" });
    assert.deepEqual(parseFeedback({ notificationType: "Bounce", bounce: { bounceType: "Permanent", bounceSubType: "General", bouncedRecipients: [{ emailAddress: "b@x.com" }] } }),
      { method: "sesBounce", addresses: ["b@x.com"], detail: "General" });
    assert.equal(parseFeedback({ notificationType: "Bounce", bounce: { bounceType: "Transient", bouncedRecipients: [{ emailAddress: "c@x.com" }] } }), null);
  });
});

describe("handleSesFeedback", () => {
  it("skips an unparseable record instead of failing the batch", async () => {
    const repos = setup({});
    repos.deliveryLog.findChurchEmailByAddress = mock.fn(async () => ({ churchId: "c1", personId: "p1", contentType: "email" }));
    repos.deliveryLog.save = mock.fn(async () => undefined);
    const good = JSON.stringify({ notificationType: "Complaint", complaint: { complainedRecipients: [{ emailAddress: "a@x.com" }] }, mail: { timestamp: new Date().toISOString() } });
    mock.method(console, "warn", () => undefined);
    mock.method(console, "log", () => undefined);
    await handleSesFeedback({ Records: [{ Sns: { Message: "not json" } }, { Sns: { Message: good } }] } as SNSEvent);
    assertCalledWithMatching(repos.deliveryLog.save, { churchId: "c1", deliveryMethod: "sesComplaint" });
  });
});
