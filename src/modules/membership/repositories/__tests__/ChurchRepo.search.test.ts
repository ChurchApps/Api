import "reflect-metadata";
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { sql } from "kysely";
import { sqliteFixture } from "../../../../__tests__/sqliteFixture.spec.js";

// Issue #1206: Server Admin > Churches search returned "No churches found" for a church ID,
// because ChurchRepo.search() only matched on name.

const dbs = { membership: sqliteFixture("membership") };

mock.module("../../../../shared/infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: (moduleName: string) => dbs[moduleName] } } });
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen" } } });

let pilot = false;
const productionPilot = await import("../../../../shared/infrastructure/demo/productionPilot.js");
mock.module("../../../../shared/infrastructure/demo/productionPilot.js", { exports: { ...productionPilot, inPilot: () => pilot, reservedPilot: (id: string) => id === "tstcsrch3" } });

const { ChurchRepo } = await import("../ChurchRepo.js");

describe("ChurchRepo.search", () => {
  before(async () => {
    await cleanup();
    await dbs.membership.insertInto("churches" as never).values([
      { id: "tstcsrch1", name: "Tstcsrch First Baptist Church", subDomain: "tstcsrchfirst" },
      { id: "tstcsrch2", name: "Tstcsrch Grace Fellowship", subDomain: "tstcsrchgrace" },
      { id: "tstcsrch3", name: "Tstcsrch Internal Fellowship", subDomain: "tstcsrchinternal" }
    ] as never).execute();
  });

  after(async () => {
    await cleanup();
    await dbs.membership.destroy();
  });

  const ids = (rows: { id?: string }[]) => rows.map((r) => r.id);

  it("finds a church by its id", async () => {
    assert.deepEqual(ids(await new ChurchRepo().search("tstcsrch2", true)), ["tstcsrch2"]);
  });

  it("still finds a church by name, with spaces between any words", async () => {
    assert.deepEqual(ids(await new ChurchRepo().search("Tstcsrch First Church", true)), ["tstcsrch1"]);
  });

  // Production log: the reserved internal church matched a name, then loading its logo failed the whole search.
  it("leaves out the internal church unless its own user is asking", async () => {
    assert.deepEqual(ids(await new ChurchRepo().search("Tstcsrch Fellowship", false)), ["tstcsrch2"]);
    pilot = true;
    assert.deepEqual(ids(await new ChurchRepo().search("Tstcsrch Fellowship", false)), ["tstcsrch2", "tstcsrch3"]);
    pilot = false;
  });
});

async function cleanup() {
  await sql`DELETE FROM churches WHERE id IN ('tstcsrch1', 'tstcsrch2', 'tstcsrch3')`.execute(dbs.membership);
}
