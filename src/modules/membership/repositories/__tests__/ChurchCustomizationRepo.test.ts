import "reflect-metadata";
import { InMemoryMembershipDb } from "../../__mocks__/InMemoryMembershipDb";

const mockDb = new InMemoryMembershipDb();
jest.mock("../../db/index", () => ({ getDb: () => mockDb }));
let mockId = 0;
jest.mock("@churchapps/apihelper", () => ({ UniqueIdHelper: { shortId: () => "id" + (++mockId) } }));

import { ChurchCustomizationRepo } from "../ChurchCustomizationRepo";

const C = "church1";
const repo = new ChurchCustomizationRepo();
const json = (id: string, n = 1) => JSON.stringify({ engine: 1, id, name: `${id} v${n}` });

beforeEach(() => mockDb.reset());

describe("ChurchCustomizationRepo", () => {
  it("publish adds monotonic versions and carries enabled/sort forward", async () => {
    const v1 = await repo.publish(C, "safety", "Safety", json("safety"), "u1");
    expect(v1).toMatchObject({ version: 1, enabled: true, sort: 0, status: "published", updatedBy: "u1" });
    await repo.setEnabled(C, "safety", false);
    await repo.reorder(C, ["other", "safety"]);
    const v2 = await repo.publish(C, "safety", "Safety", json("safety", 2), "u2");
    expect(v2).toMatchObject({ version: 2, enabled: false, sort: 1 });
    expect((await repo.loadHistory(C, "safety")).map((r) => r.version)).toEqual([2, 1]);
    expect((await repo.loadVersion(C, "safety", 1)).manifestJson).toBe(json("safety"));
  });

  it("a new pack sorts after the existing ones unless a sort is given", async () => {
    await repo.publish(C, "a", "A", json("a"), "u1");
    expect((await repo.publish(C, "b", "B", json("b"), "u1")).sort).toBe(1);
    expect((await repo.publish(C, "c", "C", json("c"), "u1", 0)).sort).toBe(0);
  });

  it("loadActivePublished returns the latest version per pack, skipping disabled packs (not falling back to an older version)", async () => {
    await repo.publish(C, "b", "B", json("b"), "u1");
    await repo.publish(C, "a", "A", json("a"), "u1");
    await repo.publish(C, "a", "A", json("a", 2), "u1");
    await repo.publish(C, "z", "Z", json("z"), "u1");
    await repo.setEnabled(C, "z", false);
    await repo.reorder(C, ["a", "b", "z"]);

    const active = await repo.loadActivePublished(C);
    expect(active.map((r) => [r.packId, r.version])).toEqual([["a", 2], ["b", 1]]);
    expect((await repo.loadLatestPerPack(C)).map((r) => [r.packId, r.version, r.enabled])).toEqual([["a", 2, true], ["b", 1, true], ["z", 1, false]]);
  });

  it("deletePack archives every version; publishing again continues the version number", async () => {
    await repo.publish(C, "a", "A", json("a"), "u1");
    await repo.publish(C, "a", "A", json("a", 2), "u1");
    await repo.setEnabled(C, "a", false);
    await repo.deletePack(C, "a");
    expect(await repo.loadLatestPerPack(C)).toEqual([]);
    expect(await repo.loadActivePublished(C)).toEqual([]);
    expect(await repo.loadLatest(C, "a")).toBeNull();
    expect((await repo.loadHistory(C, "a")).every((r) => r.status === "archived" && r.enabled === false)).toBe(true);

    const again = await repo.publish(C, "a", "A", json("a", 3), "u1");
    expect(again).toMatchObject({ version: 3, enabled: true });
  });

  it("setEnabled on an unknown pack returns null; everything is church-scoped", async () => {
    expect(await repo.setEnabled(C, "missing", true)).toBeNull();
    await repo.publish(C, "a", "A", json("a"), "u1");
    expect(await repo.loadActivePublished("other")).toEqual([]);
    expect(await repo.loadVersion("other", "a", 1)).toBeNull();
  });
});
