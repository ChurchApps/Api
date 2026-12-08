import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

const gateway = { loadPeople: mock.fn(async (..._args: unknown[]): Promise<unknown> => undefined) };
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => gateway } });

const { CheckedInByHelper } = await import("../CheckedInByHelper.js");

describe("CheckedInByHelper", () => {
  beforeEach(() => { gateway.loadPeople = mock.fn(async (..._args: unknown[]): Promise<unknown> => undefined); });

  it("clears ids that are not people in the church and keeps the rest", async () => {
    gateway.loadPeople.mock.mockImplementation(async () => [{ id: "mom", displayName: "Mary Smith" }]);
    const visits = [{ checkedInById: "mom" }, { checkedInById: "outsider" }, {}];
    await CheckedInByHelper.keepChurchPeopleOnly("c1", visits);
    assertCalledWith(gateway.loadPeople, "c1", ["mom", "outsider"]);
    assert.deepEqual(visits.map((v) => v.checkedInById), ["mom", undefined, undefined]);
  });

  it("skips the lookup when no visit names a checked-in-by person", async () => {
    await CheckedInByHelper.keepChurchPeopleOnly("c1", [{}, {}]);
    await CheckedInByHelper.attachNames("c1", [{}, undefined]);
    assert.equal(gateway.loadPeople.mock.callCount(), 0);
  });

  it("attaches display names, blank for a person no longer found", async () => {
    gateway.loadPeople.mock.mockImplementation(async () => [{ id: "mom", displayName: "Mary Smith" }]);
    const targets: { checkedInById?: string; checkedInBy?: string }[] = [{ checkedInById: "mom" }, { checkedInById: "mom" }, { checkedInById: "gone" }, {}];
    await CheckedInByHelper.attachNames("c1", targets);
    assertCalledWith(gateway.loadPeople, "c1", ["mom", "gone"]);
    assert.deepEqual(targets.map((t) => t.checkedInBy), ["Mary Smith", "Mary Smith", "", undefined]);
  });
});
