import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Post, Setting } from "../../models/index.js";

mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadPeople: async () => [], loadChurch: async () => ({ name: "Grace" }) }) } });
const pageVisibilityHelper = await import("../../helpers/PageVisibilityHelper.js");
const postVisibilityHelper = await import("../../helpers/PostVisibilityHelper.js").catch(() => ({}));
mock.module("../../helpers/index.js", { exports: { Permissions: { content: { edit: { contentType: "Content", action: "Edit" } } }, ...pageVisibilityHelper, ...postVisibilityHelper } });
mock.module("../ContentBaseController.js", {
  exports: {
    ContentBaseController: class {
      json(obj: unknown, status: number) { return { obj, status }; }
      bumpSiteCache() {}
    }
  }
});

const { PostController } = await import("../PostController.js");

type Viewer = { churchId: string; personId: string; membershipStatus: string; checkAccess: () => boolean } | null;
const viewer = (membershipStatus: string, canEdit = false, churchId = "c1"): Viewer => ({ churchId, personId: "x", membershipStatus, checkAccess: () => canEdit });

const POSTS: Post[] = [
  { id: "open", churchId: "c1", publishDate: new Date("2026-01-01"), title: "Open", slug: "open", content: "open body", category: "News" },
  { id: "mem", churchId: "c1", publishDate: new Date("2026-01-01"), title: "Members", slug: "mem", content: "member body", category: "Family" },
  { id: "stf", churchId: "c1", publishDate: new Date("2026-01-01"), title: "Staff", slug: "stf", content: "staff body", category: "Office" }
];

function makeController(au: Viewer, visibility: Record<string, string> = { mem: "members", stf: "staff" }) {
  let value = JSON.stringify(visibility);
  const visible = (excludeIds: string[] = []) => POSTS.filter((p) => !excludeIds.includes(p.id)).map((p) => ({ ...p }));
  const repos = {
    setting: {
      loadByKeyNames: mock.fn(async () => [{ id: "s1", value }] as Setting[]),
      save: mock.fn(async (s: Setting) => { value = s.value; return s; })
    },
    post: {
      loadPublished: mock.fn(async (_churchId: string, options: { excludeIds?: string[] } = {}) => visible(options.excludeIds)),
      loadPublishedCategories: mock.fn(async (_churchId: string, excludeIds?: string[]) => visible(excludeIds).map((p) => p.category)),
      loadPublishedBySlug: mock.fn(async (_churchId: string, slug: string) => visible().find((p) => p.slug === slug) ?? null),
      load: mock.fn(async (_churchId: string, id: string) => visible().find((p) => p.id === id) ?? null),
      loadAll: mock.fn(async () => visible()),
      save: mock.fn(async (p: Post) => ({ ...p, id: p.id || "new" })),
      delete: mock.fn(async () => {})
    }
  };
  const controller = new PostController();
  Object.assign(controller, {
    repos,
    authUser: () => { if (!au) throw new Error("no user"); return au; },
    actionWrapperAnon: (_req: unknown, _res: unknown, action: () => unknown) => action(),
    actionWrapper: (_req: unknown, _res: unknown, action: (a: Viewer) => unknown) => action(au)
  });
  const headers: Record<string, string> = {};
  let sent = "";
  const res = { set: (k: string, v: string) => { headers[k] = v; }, send: (body: string) => { sent = body; } } as unknown as express.Response;
  const req = (body?: unknown) => ({ query: {}, body }) as express.Request;
  return { controller, repos, res, req, headers, sent: () => sent, map: () => JSON.parse(value) as Record<string, string> };
}

const ids = (posts: unknown) => (posts as Post[]).map((p) => p.id);

describe("PostController public reads", () => {
  it("the anonymous list and categories leave restricted posts out", async () => {
    const t = makeController(null);
    const posts = (await t.controller.loadPublic("c1", t.req(), t.res)) as Post[];
    assert.deepEqual(ids(posts), ["open"]);
    assert.equal(posts[0].visibility, "everyone");
    assert.deepEqual(await t.controller.loadPublicCategories("c1", t.req(), t.res), ["News"]);
  });

  it("a member also gets members posts and staff get everything", async () => {
    const member = makeController(viewer("Member"));
    const posts = (await member.controller.loadPublic("c1", member.req(), member.res)) as Post[];
    assert.deepEqual(posts.map((p) => [p.id, p.visibility]), [["open", "everyone"], ["mem", "members"]]);
    assert.deepEqual(await member.controller.loadPublicCategories("c1", member.req(), member.res), ["News", "Family"]);
    const staff = makeController(viewer("Staff"));
    assert.deepEqual(ids(await staff.controller.loadPublic("c1", staff.req(), staff.res)), ["open", "mem", "stf"]);
  });

  it("a token for another church counts as anonymous", async () => {
    const t = makeController(viewer("Staff", true, "c2"));
    assert.deepEqual(ids(await t.controller.loadPublic("c1", t.req(), t.res)), ["open"]);
  });

  it("only responses to a signed-in caller are marked uncacheable", async () => {
    const member = makeController(viewer("Member"));
    await member.controller.loadPublic("c1", member.req(), member.res);
    assert.equal(member.headers["Cache-Control"], "private, no-store");
    const anonymous = makeController(null);
    await anonymous.controller.loadPublic("c1", anonymous.req(), anonymous.res);
    assert.equal(anonymous.headers["Cache-Control"], undefined);
  });

  it("the slug read gives anonymous callers a marker with no title or content", async () => {
    const t = makeController(null);
    assert.deepEqual(await t.controller.loadPublicBySlug("c1", "mem", t.req(), t.res), { restricted: true, visibility: "members" });
    assert.equal(((await t.controller.loadPublicBySlug("c1", "open", t.req(), t.res)) as Post).content, "open body");
    assert.equal(await t.controller.loadPublicBySlug("c1", "nope", t.req(), t.res), null);
  });

  it("the slug read gives a member the members post but not the staff post", async () => {
    const t = makeController(viewer("Member"));
    const post = (await t.controller.loadPublicBySlug("c1", "mem", t.req(), t.res)) as Post;
    assert.equal(post.content, "member body");
    assert.equal(post.visibility, "members");
    assert.deepEqual(await t.controller.loadPublicBySlug("c1", "stf", t.req(), t.res), { restricted: true, visibility: "staff" });
  });

  it("RSS leaves restricted posts out even for a staff token", async () => {
    const t = makeController(viewer("Staff", true));
    await t.controller.rss("c1", t.req(), t.res);
    assert.ok(t.sent().includes("<title>Open</title>"));
    assert.ok(!t.sent().includes("<title>Members</title>"));
    assert.ok(!t.sent().includes("<title>Staff</title>"));
  });
});

describe("PostController signed-in reads", () => {
  it("an editor sees every post with its audience", async () => {
    const t = makeController(viewer("Visitor", true));
    const posts = (await t.controller.loadAll(t.req(), t.res)) as Post[];
    assert.deepEqual(posts.map((p) => p.visibility), ["everyone", "members", "staff"]);
    assert.equal(((await t.controller.get("stf", t.req(), t.res)) as Post).visibility, "staff");
  });

  it("someone who cannot edit content does not get posts closed to them", async () => {
    const t = makeController(viewer("Visitor"));
    assert.deepEqual(ids(await t.controller.loadAll(t.req(), t.res)), ["open"]);
    assert.deepEqual(await t.controller.get("mem", t.req(), t.res), { restricted: true, visibility: "members" });
  });
});

describe("PostController writes", () => {
  it("save sets, clears and keeps the audience with one settings write", async () => {
    const t = makeController(viewer("Staff", true));
    await t.controller.save(t.req([{ title: "New", visibility: "staff" }, { id: "mem", visibility: "everyone" }, { id: "stf", title: "No field" }]), t.res);
    assert.deepEqual(t.map(), { stf: "staff", new: "staff" });
    assert.equal(t.repos.setting.save.mock.callCount(), 1);
  });

  it("save without a visibility field leaves the setting alone", async () => {
    const t = makeController(viewer("Staff", true));
    await t.controller.save(t.req([{ id: "mem", title: "Renamed" }]), t.res);
    assert.equal(t.repos.setting.save.mock.callCount(), 0);
    assert.deepEqual(t.map(), { mem: "members", stf: "staff" });
  });

  it("delete drops the post from the setting", async () => {
    const t = makeController(viewer("Staff", true));
    await t.controller.delete("mem", t.req(), t.res);
    assert.deepEqual(t.map(), { stf: "staff" });
    await t.controller.delete("open", t.req(), t.res);
    assert.equal(t.repos.setting.save.mock.callCount(), 1);
  });
});

describe("PostController drafts", () => {
  it("shows drafts and scheduled posts to editors only", async () => {
    const drafts: Post[] = [{ id: "draft", churchId: "c1", title: "Draft" }, { id: "later", churchId: "c1", title: "Later", publishDate: new Date(Date.now() + 86400000) }];
    for (const canEdit of [true, false]) {
      const t = makeController(viewer("Member", canEdit), {});
      t.repos.post.loadAll.mock.mockImplementation(async () => [...POSTS, ...drafts]);
      t.repos.post.load.mock.mockImplementation(async () => drafts[0]);
      assert.equal(ids(await t.controller.loadAll(t.req(), t.res)).includes("draft"), canEdit);
      assert.equal(ids(await t.controller.loadAll(t.req(), t.res)).includes("later"), canEdit);
      assert.equal(!!(await t.controller.get("draft", t.req() as express.Request<{}, {}, null>, t.res)), canEdit);
    }
  });
});
