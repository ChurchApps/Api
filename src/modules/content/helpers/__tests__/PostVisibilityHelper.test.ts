import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { Setting } from "../../models/index.js";
import { PostVisibilityHelper, POST_VISIBILITY_KEY } from "../PostVisibilityHelper.js";

const map = { p1: "members", p2: "staff" };
const makeRepos = (rows: Partial<Setting>[]) => ({ setting: { loadByKeyNames: mock.fn(async () => rows as Setting[]), save: mock.fn(async (s: Setting) => s) } });

describe("PostVisibilityHelper", () => {
  it("normalize keeps members and staff and treats anything else as everyone", () => {
    assert.equal(PostVisibilityHelper.normalize("members"), "members");
    assert.equal(PostVisibilityHelper.normalize("staff"), "staff");
    for (const value of ["everyone", "groups", "", null, undefined, 1]) assert.equal(PostVisibilityHelper.normalize(value), "everyone");
  });

  it("hiddenIds follows the page audience rules", () => {
    const hidden = (au: Parameters<typeof PostVisibilityHelper.hiddenIds>[2]) => PostVisibilityHelper.hiddenIds(map, "c1", au);
    assert.deepEqual(hidden(null), ["p1", "p2"]);
    assert.deepEqual(hidden({ churchId: "c1", personId: "x", membershipStatus: "Visitor" }), ["p1", "p2"]);
    assert.deepEqual(hidden({ churchId: "c1", personId: "x", membershipStatus: "Member" }), ["p2"]);
    assert.deepEqual(hidden({ churchId: "c1", personId: "x", membershipStatus: "Staff" }), []);
    assert.deepEqual(hidden({ churchId: "c2", personId: "x", membershipStatus: "Staff" }), ["p1", "p2"]);
  });

  it("loadMap reads the church setting and drops values that restrict nothing", async () => {
    const repos = makeRepos([{ id: "s1", value: JSON.stringify({ ...map, p3: "everyone", p4: "bogus" }) }]);
    assert.deepEqual(await PostVisibilityHelper.loadMap(repos, "c1"), map);
    assert.deepEqual(repos.setting.loadByKeyNames.mock.calls[0].arguments as unknown[], ["c1", [POST_VISIBILITY_KEY]]);
  });

  it("loadMap is empty for a missing row or unusable JSON", async () => {
    assert.deepEqual(await PostVisibilityHelper.loadMap(makeRepos([]), "c1"), {});
    for (const value of ["{oops", "null", "[]", "\"members\"", ""]) assert.deepEqual(await PostVisibilityHelper.loadMap(makeRepos([{ id: "s1", value }]), "c1"), {});
  });

  it("saveMap writes one non-public church setting", async () => {
    const repos = makeRepos([]);
    await PostVisibilityHelper.saveMap(repos, "c1", map);
    assert.deepEqual(repos.setting.save.mock.calls[0].arguments[0], { churchId: "c1", keyName: "postVisibility", value: JSON.stringify(map), public: 0 });
  });

  it("attach labels every post", () => {
    const posts = PostVisibilityHelper.attach([{ id: "p1" }, { id: "p9" }], map);
    assert.deepEqual(posts.map((p) => p.visibility), ["members", "everyone"]);
  });
});
