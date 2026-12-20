import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { anyInBatches } from "../anyInBatches.js";

const churches = Array.from({ length: 30 }, (_, i) => "c" + i);

describe("anyInBatches", () => {
  it("stops after the batch where a church answers yes", async () => {
    const checked: string[] = [];
    const found = await anyInBatches(churches, 3, async (id) => { checked.push(id); return id === "c4"; });
    assert.equal(found, true);
    assert.deepEqual(checked, ["c0", "c1", "c2", "c3", "c4", "c5"]);
  });

  it("checks every church when none answers yes", async () => {
    const checked: string[] = [];
    const found = await anyInBatches(churches, 3, async (id) => { checked.push(id); return undefined; });
    assert.equal(found, false);
    assert.equal(checked.length, 30);
  });

  it("runs each batch together", async () => {
    let inFlight = 0;
    let most = 0;
    await anyInBatches(churches.slice(0, 9), 3, async () => {
      most = Math.max(most, ++inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return null;
    });
    assert.equal(most, 3);
  });

  it("returns false for no churches", async () => {
    assert.equal(await anyInBatches([], 3, async () => true), false);
  });
});
