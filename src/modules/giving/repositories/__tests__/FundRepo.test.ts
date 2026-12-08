import "reflect-metadata";
import { afterEach, describe, it, mock } from "node:test";
import { assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";

const mockedGetDb = mock.fn<() => unknown>();
mock.module("../../db/index.js", { exports: { getDb: mockedGetDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "fund_generated" } } });

const { FundRepo } = await import("../FundRepo.js");

type WhereChain = { where: () => WhereChain; execute: () => Promise<void> };

describe("FundRepo visible flag persistence", () => {
  afterEach(() => mock.restoreAll());

  it("includes visible in the insert values on create", async () => {
    const values = mock.fn((_v: unknown) => ({ execute: () => Promise.resolve() }));
    mockedGetDb.mock.mockImplementation(() => ({ insertInto: () => ({ values }) }));

    const repo = new FundRepo();
    await repo.save({ churchId: "C1", name: "Missions", visible: false });

    assertCalledWithMatching(values, { visible: false });
  });

  it("includes visible in the update values on update", async () => {
    const whereChain: WhereChain = { where: () => whereChain, execute: () => Promise.resolve() };
    const set = mock.fn((_v: unknown) => whereChain);
    mockedGetDb.mock.mockImplementation(() => ({ updateTable: () => ({ set }) }));

    const repo = new FundRepo();
    await repo.save({ id: "fund_1", churchId: "C1", name: "Missions", visible: false });

    assertCalledWithMatching(set, { visible: false });
  });
});
