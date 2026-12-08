import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { Time } from "../../models/index.js";
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: mock.fn() } });

const { SignupDeadlineHelper } = await import("../SignupDeadlineHelper.js");

// Issue #1325: the deadline counts back from the first service time, not from midnight UTC.
describe("SignupDeadlineHelper.compute", () => {
  const plan = { id: "p1", serviceDate: new Date("2026-10-25"), signupDeadlineHours: 2 };

  it("counts back from the first service time", () => {
    const times: Time[] = [
      { startTime: new Date("2026-10-25T17:00:00Z"), serviceTimeType: "service" },
      { startTime: new Date("2026-10-25T15:00:00Z"), serviceTimeType: "service" }
    ];
    assert.equal(SignupDeadlineHelper.compute(plan, times)?.toISOString(), "2026-10-25T13:00:00.000Z");
  });

  it("ignores an earlier rehearsal when the plan has a service time", () => {
    const times: Time[] = [
      { startTime: new Date("2026-10-25T13:00:00Z"), serviceTimeType: "rehearsal" },
      { startTime: new Date("2026-10-25T15:00:00Z"), serviceTimeType: "service" }
    ];
    assert.equal(SignupDeadlineHelper.compute(plan, times)?.toISOString(), "2026-10-25T13:00:00.000Z");
  });

  it("falls back to 9:00 on the service date in the church's zone when there are no times", () => {
    assert.equal(SignupDeadlineHelper.compute(plan, [], "America/Chicago")?.toISOString(), "2026-10-25T12:00:00.000Z");
  });

  it("has no deadline when the hours are blank or zero", () => {
    assert.equal(SignupDeadlineHelper.compute({ ...plan, signupDeadlineHours: null }, []), null);
    assert.equal(SignupDeadlineHelper.compute({ ...plan, signupDeadlineHours: 0 }, []), null);
  });
});
