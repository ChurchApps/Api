import assert from "node:assert/strict";
import { it } from "node:test";
import { loadGrouped } from "../loadGrouped.js";

it("batches unique ids without losing row order or repeating answers across batches", async () => {
  const ids = Array.from({ length: 1201 }, (_, i) => "s" + i);
  const sizes: number[] = [];
  const groups = await loadGrouped([...ids, "s1", "s501"], async (batch) => {
    sizes.push(batch.length);
    return batch.flatMap((id) => [{ id, value: "first" }, { id, value: "second" }]);
  }, (row) => row.id);
  assert.deepEqual(sizes, [500, 500, 201]);
  assert.deepEqual([...groups.keys()], ids);
  assert.deepEqual(groups.get("s501").map((r) => r.value), ["first", "second"]);
});
