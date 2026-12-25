import assert from "node:assert/strict";
import { it } from "node:test";
import { saveSortOrder } from "../saveSortOrder.js";

it("persists only changed positions in order, starting at one for sections and elements", async () => {
  const items = [{ id: "a", sort: 3 }, { id: "b", sort: 2 }, { id: "c", sort: 90 }];
  const saved: string[] = [];
  await saveSortOrder(items, async item => saved.push(item.id));
  assert.deepEqual(items.map(item => item.sort), [1, 2, 3]);
  assert.deepEqual(saved, ["a", "c"]);
});

it("starts links at zero and reports a failed save", async () => {
  const items = [{ sort: 1 }, { sort: 2 }];
  await assert.rejects(saveSortOrder(items, async item => {
    if (item.sort === 1) throw new Error("write failure");
  }, 0), /write failure/);
  assert.deepEqual(items, [{ sort: 0 }, { sort: 1 }]);
});
