const { test } = require("node:test");
const assert = require("node:assert/strict");
const { plan } = require("./prod/subdomain-plan.cjs");
const c = (id, value, active = true) => ({ id, value, active });
test("observed first match retains its URL, skipping reserved, archived and planned names", async () => {
  const rows = [
    c("A", "hope"),
    c("B", "hope"),
    c("Z", "hope"),
    c("C", "hope2", false),
    c("D", "hope4"),
    c("E", "hope4"),
  ];
  const p = await plan(rows, [{ value: "HOPE3" }], 63, async (key) =>
    rows.filter((r) => r.active && r.value === key).reverse(),
  );
  assert.equal(p.groups[0].owner, "Z");
  assert.deepEqual(
    p.groups[0].members.map((m) => m.next),
    ["hope5", "hope6", undefined],
  );
  assert.equal(p.groups[1].owner, "E");
  assert.equal(p.groups[1].members[0].next, "hope42");
});
test("unstable first rows never result in a rename", async () => {
  const rows = [c("a", "hope"), c("b", "hope")];
  let count = 0;
  const result = await plan(rows, [], 63, async () => (count++ % 2 ? rows : rows.toReversed()));
  assert.equal(result.groups[0].owner, null);
  assert(result.groups[0].members.every((m) => !m.next));
});
test("long names are bounded and normalization drift stops the plan", async () => {
  const rows = [c("a", "abcdefgh"), c("b", "abcdefgh")];
  assert.equal(
    (await plan(rows, [], 8, async (key) => rows.filter((r) => r.value === key))).groups[0].members[1].next,
    "abcdefg2",
  );
  await assert.rejects(
    plan(rows, [], 8, async () => [rows[0]]),
    /groups differ/,
  );
});
