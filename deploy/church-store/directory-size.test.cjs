const test = require("node:test");
const assert = require("node:assert/strict");
const { routing, handler } = require("./prod/directory-size.cjs");
test("read-only directory preflight counts active owners and never returns names or keys", async () => {
  assert.deepEqual(await handler(null), { phase: "challenge" });
  const church = (id, value, active = 1) => ({ id, value, active, recent: 1 });
  const rows = [
    church("one", "BÜCHER"),
    church("two", "xn--bcher-kva"),
    church("three", "abc"),
    church("four", "abc", 0),
    church("five", "not a slug"),
  ];
  const counts = routing(rows, [church("three", "abc"), church("other", "abc")]);
  assert.deepEqual(counts, {
    rows: 4,
    invalid: 1,
    duplicates: 1,
    invalidRecent: 1,
    groups: 1,
    churchesInGroups: 2,
    distinctSpellings: 1,
    multipleRecent: 1,
    sites: 2,
    siteOverlap: 1,
  });
});
