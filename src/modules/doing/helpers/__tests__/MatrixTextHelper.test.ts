import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { OverviewEmailRow } from "../MatrixEmailHelper.js";
import type { MessagingModuleGateway } from "../../../../shared/modules/MessagingModuleGateway.js";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

type SendPersonText = MessagingModuleGateway["sendPersonText"];
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: {} } });
const newSendMock = () => mock.fn<SendPersonText>(async () => ({ ok: true }) as Awaited<ReturnType<SendPersonText>>);
let sendPersonTextMock = newSendMock();
const people: Record<string, { id: string; firstName: string; lastName: string; mobilePhone: string; smsOptedOut: boolean | number; optedOut?: boolean }> = {
  P1: { id: "P1", firstName: "Donald", lastName: "Clark", mobilePhone: "(555) 010-1000", smsOptedOut: false },
  P2: { id: "P2", firstName: "Carol", lastName: "Clark", mobilePhone: "1-555-010-1000", smsOptedOut: false }, // shares Donald's phone
  P3: { id: "P3", firstName: "Sam", lastName: "Smith", mobilePhone: "555-010-3000", smsOptedOut: true },
  P4: { id: "P4", firstName: "Pat", lastName: "Jones", mobilePhone: "", smsOptedOut: false },
  P5: { id: "P5", firstName: "Lee", lastName: "Wong", mobilePhone: "555-010-5000", smsOptedOut: 0, optedOut: true }
};
let parents: object[] = [];
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({ loadParents: async () => parents, loadPerson: async (_c: string, id: string) => people[id] || null, loadChurch: async () => ({ name: "Grace Church" }) }),
    getMessagingModuleGateway: () => ({ sendPersonText: (...args: Parameters<SendPersonText>) => sendPersonTextMock(...args) })
  }
});

const { MatrixTextHelper } = await import("../MatrixTextHelper.js");

const rows: OverviewEmailRow[] = ["P1", "P2", "P3", "P4", "P5", "P1"].map((personId, i) => ({ personId, planId: "PL" + (i % 2), planName: "Sunday", serviceDate: "2026-10-18", positionName: "Usher" }));
rows.push({ personId: null, planId: "PL0", planName: "Sunday", serviceDate: "2026-10-18", positionName: "Greeter" });

// jest's mockReset().mockResolvedValue({ ok: true }): a fresh mock each test.
beforeEach(() => { sendPersonTextMock = newSendMock(); });

describe("MatrixTextHelper", () => {
  it("previews eligible, opted-out and no-phone volunteers once each", async () => {
    assert.deepEqual(await MatrixTextHelper.preview("CH1", rows), { totalMembers: 5, eligibleCount: 2, optedOutCount: 1, noPhoneCount: 1, capped: false });
    assert.equal(sendPersonTextMock.mock.callCount(), 0);
  });

  it("texts each eligible volunteer through the church's provider", async () => {
    const result = await MatrixTextHelper.send("CH1", rows, "Hi {{firstName}}, thanks for serving!");
    assertObjectContains(result, { recipientCount: 2, successCount: 2, failCount: 0, eligibleCount: 2, optedOutCount: 1, noPhoneCount: 1 });
    assert.deepEqual(sendPersonTextMock.mock.calls.map((c) => [c.arguments[1], c.arguments[2].phoneNumber, c.arguments[3], c.arguments[4]]), [
      ["P1", "(555) 010-1000", "Hi {{firstName}}, thanks for serving!", "Grace Church"],
      ["P5", "555-010-5000", "Hi {{firstName}}, thanks for serving!", "Grace Church"]
    ]);
  });

  it("texts a child's parents, once per phone, and reaches a child with no phone through them", async () => {
    parents = [
      { childId: "P4", childName: "Pat", personId: "mom", mobilePhone: "555-010-7000", smsOptedOut: false },
      { childId: "P5", childName: "Lee", personId: "dad", mobilePhone: "(555) 010-5000", smsOptedOut: false },
      { childId: "P5", childName: "Lee", personId: "P1", mobilePhone: "555-010-1000", smsOptedOut: false },
      { childId: "P4", childName: "Pat", personId: "quiet", mobilePhone: "555-010-8000", smsOptedOut: true }
    ];
    try {
      const result = await MatrixTextHelper.send("CH1", rows, "Hi");
      assert.equal(result.noPhoneCount, 0);
      assert.deepEqual(sendPersonTextMock.mock.calls.map((c) => [c.arguments[1], c.arguments[3]]), [["P1", "Hi"], ["mom", "For Pat: Hi"], ["dad", "For Lee: Hi"]]);
    } finally { parents = []; }
  });

  it("stops and reports when the church has no texting provider", async () => {
    sendPersonTextMock.mock.mockImplementation(async () => ({ ok: false, reason: "no_provider" }) as Awaited<ReturnType<SendPersonText>>);
    const result = await MatrixTextHelper.send("CH1", rows, "Hi");
    assert.equal(result.error, "no_provider");
    assert.equal(sendPersonTextMock.mock.callCount(), 1);
  });
});
