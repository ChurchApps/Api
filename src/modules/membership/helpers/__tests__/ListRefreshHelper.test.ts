import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
import type { Repos } from "../../repositories/index.js";

mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: {} } });
// Stubs only: jest gave undefined for these, ESM needs the names to exist.
mock.module("../../../../shared/modules/index.js", { exports: { getDoingModuleGateway: mock.fn(), getMembershipModuleGateway: mock.fn() } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { fromAddress: () => "from", sendTransactional: mock.fn() } } });
mock.module("../ListRuleHelper.js", { exports: { ListRuleHelper: {} } });
mock.module("../index.js", {
  exports: {
    Environment: {},
    UserHelper: { escapeHtml: (v: string) => (v || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") }
  }
});

const { ListRefreshHelper } = await import("../ListRefreshHelper.js");

describe("ListRefreshHelper.getNamesHtml", () => {
  const repos = (people: Record<string, unknown>[]) => Object.assign({} as Repos, { person: { loadByIds: mock.fn(async () => people) } });

  it("lists escaped display names under a heading", async () => {
    const html = await ListRefreshHelper.getNamesHtml(repos([{ displayName: "Ann <Lee>" }, { firstName: "Bo", lastName: "Kim" }]), "ch1", "Added", ["a", "b"]);
    assert.equal(html, "<h3>Added</h3><ul><li>Ann &lt;Lee&gt;</li><li>Bo Kim</li></ul>");
  });

  it("returns nothing when no one changed", async () => {
    assert.equal(await ListRefreshHelper.getNamesHtml(repos([]), "ch1", "Removed", []), "");
  });

  it("caps the names at 100 and counts the rest", async () => {
    const ids = Array.from({ length: 130 }, (_, i) => "p" + i);
    const r = repos([{ displayName: "Someone" }]);
    const html = await ListRefreshHelper.getNamesHtml(r, "ch1", "Added", ids);
    assertCalledWith(r.person.loadByIds, "ch1", ids.slice(0, 100));
    assert.ok(html.includes("<p>And 30 more.</p>"));
  });
});
