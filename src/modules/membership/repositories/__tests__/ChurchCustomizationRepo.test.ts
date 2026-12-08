import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

const { InMemoryMembershipDb } = await import("../../__mocks__/InMemoryMembershipDb.js");

const mockDb = new InMemoryMembershipDb();
mock.module("../../db/index.js", { exports: { getDb: () => mockDb } });
let mockId = 0;
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "id" + (++mockId) } } });

const { ChurchCustomizationRepo } = await import("../ChurchCustomizationRepo.js");

const C = "church1";
const repo = new ChurchCustomizationRepo();
const json = (id: string, n = 1) => JSON.stringify({ engine: 1, id, name: `${id} v${n}` });

beforeEach(() => mockDb.reset());

describe("ChurchCustomizationRepo", () => {
  it("publish adds monotonic versions and carries enabled/sort forward", async () => {
    const v1 = await repo.publish(C, "safety", "Safety", json("safety"), "u1");
    assertObjectContains(v1, { version: 1, enabled: true, sort: 0, status: "published", updatedBy: "u1" });
    await repo.setEnabled(C, "safety", false);
    await repo.reorder(C, ["other", "safety"]);
    const v2 = await repo.publish(C, "safety", "Safety", json("safety", 2), "u2");
    assertObjectContains(v2, { version: 2, enabled: false, sort: 1 });
    assert.deepEqual((await repo.loadHistory(C, "safety")).map((r) => r.version), [2, 1]);
    assert.equal((await repo.loadVersion(C, "safety", 1)).manifestJson, json("safety"));
  });

  it("a new pack sorts after the existing ones unless a sort is given", async () => {
    await repo.publish(C, "a", "A", json("a"), "u1");
    assert.equal((await repo.publish(C, "b", "B", json("b"), "u1")).sort, 1);
    assert.equal((await repo.publish(C, "c", "C", json("c"), "u1", 0)).sort, 0);
  });

  it("loadActivePublished returns the latest version per pack, skipping disabled packs (not falling back to an older version)", async () => {
    await repo.publish(C, "b", "B", json("b"), "u1");
    await repo.publish(C, "a", "A", json("a"), "u1");
    await repo.publish(C, "a", "A", json("a", 2), "u1");
    await repo.publish(C, "z", "Z", json("z"), "u1");
    await repo.setEnabled(C, "z", false);
    await repo.reorder(C, ["a", "b", "z"]);

    const active = await repo.loadActivePublished(C);
    assert.deepEqual(active.map((r) => [r.packId, r.version]), [["a", 2], ["b", 1]]);
    assert.deepEqual((await repo.loadLatestPerPack(C)).map((r) => [r.packId, r.version, r.enabled]), [["a", 2, true], ["b", 1, true], ["z", 1, false]]);
  });

  it("deletePack archives every version; publishing again continues the version number", async () => {
    await repo.publish(C, "a", "A", json("a"), "u1");
    await repo.publish(C, "a", "A", json("a", 2), "u1");
    await repo.setEnabled(C, "a", false);
    await repo.deletePack(C, "a");
    assert.deepEqual(await repo.loadLatestPerPack(C), []);
    assert.deepEqual(await repo.loadActivePublished(C), []);
    assert.equal(await repo.loadLatest(C, "a"), null);
    assert.equal((await repo.loadHistory(C, "a")).every((r) => r.status === "archived" && r.enabled === false), true);

    const again = await repo.publish(C, "a", "A", json("a", 3), "u1");
    assertObjectContains(again, { version: 3, enabled: true });
  });

  it("setEnabled on an unknown pack returns null; everything is church-scoped", async () => {
    assert.equal(await repo.setEnabled(C, "missing", true), null);
    await repo.publish(C, "a", "A", json("a"), "u1");
    assert.deepEqual(await repo.loadActivePublished("other"), []);
    assert.equal(await repo.loadVersion("other", "a", 1), null);
  });
});
