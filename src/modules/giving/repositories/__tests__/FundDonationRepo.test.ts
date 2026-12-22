import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { Kysely, MysqlDialect, type RawBuilder } from "kysely";

const mockedGetDb = mock.fn<() => unknown>();
mock.module("../../db/index.js", { exports: { getDb: mockedGetDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen" }, DateHelper: { toMysqlDate: (d: Date) => d.toISOString() } } });

const { FundDonationRepo } = await import("../FundDonationRepo.js");

function recordingDb(executeTakeFirst: unknown) {
  const calls: { method: string; args: unknown[] }[] = [];
  const proxy: Record<string, unknown> = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "executeTakeFirst") return async () => executeTakeFirst;
      if (prop === "fn") return { sum: (c: string) => ({ as: () => ({ col: c }) }), count: (c: string) => ({ distinct: () => ({ as: () => ({ col: c }) }) }) };
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}

describe("FundDonationRepo.getTotalByFundId", () => {
  afterEach(() => mock.restoreAll());

  it("joins donations, scopes by church + fund, and returns numeric totals", async () => {
    const { proxy, calls } = recordingDb({ totalAmount: "150.50", donationCount: "3" });
    mockedGetDb.mock.mockImplementation(() => proxy);

    const result = await new FundDonationRepo().getTotalByFundId("C1", "F1");

    assert.deepEqual(result, { totalAmount: 150.5, donationCount: 3 });
    assert.equal(calls.find((c) => c.method === "selectFrom")?.args[0], "fundDonations as fd");
    assert.equal(calls.find((c) => c.method === "innerJoin")?.args[0], "donations as d");
    const wheres = calls.filter((c) => c.method === "where");
    assert.equal(wheres.some((c) => c.args[0] === "fd.churchId" && c.args[2] === "C1"), true);
    assert.equal(wheres.some((c) => c.args[0] === "fd.fundId" && c.args[2] === "F1"), true);
    assert.equal(wheres.some((c) => c.args[0] === "d.donationDate"), false);
  });

  it("adds date-range predicates when start/end supplied", async () => {
    const { proxy, calls } = recordingDb({ totalAmount: 10, donationCount: 1 });
    mockedGetDb.mock.mockImplementation(() => proxy);

    const start = new Date(2026, 0, 1);
    const end = new Date(2026, 11, 31);
    await new FundDonationRepo().getTotalByFundId("C1", "F1", start, end);

    const compiler = new Kysely({ dialect: new MysqlDialect({ pool: {} as never }) });
    const predicates = calls.filter((c) => c.method === "where" && c.args.length === 1 && typeof c.args[0] === "object")
      .map((c) => (c.args[0] as RawBuilder<unknown>).compile(compiler));
    assert.deepEqual(predicates.map((p) => [p.sql, p.parameters]), [
      ["`d`.`donationDate` >= ?", ["2026-01-01"]],
      ["`d`.`donationDate` < date(?, '+1 day')", ["2026-12-31"]]
    ]);
  });

  it("returns zeros when no rows match", async () => {
    const { proxy } = recordingDb({ totalAmount: null, donationCount: 0 });
    mockedGetDb.mock.mockImplementation(() => proxy);

    const result = await new FundDonationRepo().getTotalByFundId("C1", "missing");
    assert.deepEqual(result, { totalAmount: 0, donationCount: 0 });
  });
});
