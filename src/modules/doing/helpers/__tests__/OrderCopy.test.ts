import assert from "node:assert/strict";
import { it } from "node:test";
import { matchOrderReferences } from "../OrderCopy.js";

it("keeps unique matches without guessing between services", () => {
  const from = ["Early", "Late", "Noon", "Early"].map((name, i) => ({ id: "s" + i, name }));
  const to = ["Early", "Late", "Noon", "Noon"].map((name, i) => ({ id: "t" + i, name }));
  assert.deepEqual([...matchOrderReferences(from, to, row => row.name)], [["s1", "t1"]]);
});
