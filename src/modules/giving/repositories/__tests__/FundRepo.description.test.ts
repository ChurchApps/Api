import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";

const mockedGetDb = mock.fn<() => unknown>();
mock.module("../../db/index.js", { exports: { getDb: mockedGetDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "fund_generated" } } });

const { FundRepo, FUND_DESCRIPTION_MAX, cleanFundDescription } = await import("../FundRepo.js");

type WhereChain = { where: () => WhereChain; execute: () => Promise<void> };

describe("FundRepo description", () => {
  afterEach(() => mock.restoreAll());

  it("saves a trimmed description on create", async () => {
    const values = mock.fn((_v: Record<string, unknown>) => ({ execute: () => Promise.resolve() }));
    mockedGetDb.mock.mockImplementation(() => ({ insertInto: () => ({ values }) }));

    const result = await new FundRepo().save({ churchId: "C1", name: "Missions", description: "  Supports our partners overseas.  " });

    assertCalledWithMatching(values, { description: "Supports our partners overseas." });
    assert.equal(result.description, "Supports our partners overseas.");
  });

  it("caps the description at the column size on update", async () => {
    const whereChain: WhereChain = { where: () => whereChain, execute: () => Promise.resolve() };
    const set = mock.fn((_v: { description: string }) => whereChain);
    mockedGetDb.mock.mockImplementation(() => ({ updateTable: () => ({ set }) }));

    await new FundRepo().save({ id: "fund_1", churchId: "C1", name: "Missions", description: "x".repeat(FUND_DESCRIPTION_MAX + 50) });

    assert.equal(set.mock.calls[0].arguments[0].description.length, FUND_DESCRIPTION_MAX);
  });

  it("stores null when the description is blank or not text", () => {
    assert.equal(cleanFundDescription("   "), null);
    assert.equal(cleanFundDescription(undefined), null);
    assert.equal(cleanFundDescription(42), null);
  });

  it("returns the description from the public fund list", () => {
    const funds = new FundRepo().convertAllToModel("C1", [
      { id: "f1", churchId: "C1", name: "Building", description: "New roof", visible: true },
      { id: "f2", churchId: "C1", name: "General", visible: true }
    ]);
    assert.equal(funds[0].description, "New roof");
    assert.equal(funds[1].description, null);
  });
});
