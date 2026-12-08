import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { FundDonation } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

const calls: string[] = [];
const execute = mock.fn(async () => { calls.push("insert"); });
const db = { insertInto: () => ({ values: () => ({ execute }) }) };
mock.module("../../db/index.js", { exports: { getDb: () => db } });
const shortId = mock.fn(() => "fd");
shortId.mock.mockImplementationOnce(() => "d1");
mock.module("@churchapps/apihelper", {
  exports: {
    UniqueIdHelper: { shortId },
    DateHelper: { toMysqlDate: (d: Date) => d.toISOString() },
    ArrayHelper: { getOne: () => null }
  }
});
const emitMock = mock.fn(async (..._args: unknown[]) => { calls.push("emit"); });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: emitMock } } });
const fundSaveMock = mock.fn(async (fd: FundDonation) => { calls.push("fund:" + fd.fundId); return { ...fd, id: "fd-" + fd.fundId }; });
mock.module("../FundDonationRepo.js", { exports: { FundDonationRepo: class { save = fundSaveMock; } } });

const { DonationRepo } = await import("../DonationRepo.js");

describe("DonationRepo.save with fund rows", () => {
  it("writes the fund rows before donation.created fires", async () => {
    const saved = await new DonationRepo().save(
      { churchId: "c1", personId: "p1", amount: 75, donationDate: new Date("2026-11-08T12:00:00Z"), method: "Check" },
      [{ fundId: "f1", amount: 50 }, { fundId: "f2", amount: 25 }]
    );

    assert.deepEqual(calls, ["insert", "fund:f1", "fund:f2", "emit"]);
    assertCalledWith(fundSaveMock, { churchId: "c1", donationId: "d1", fundId: "f1", amount: 50 });
    assertCalledWith(emitMock, "c1", "donation.created", saved);
    assert.equal(saved.id, "d1");
  });
});
