import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
import type { Repos } from "../../repositories/index.js";
import type { List } from "../../models/index.js";

const emit = mock.fn();

const setPersonFieldMock = mock.fn();
const getPeopleIdsMock = mock.fn();
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: {} } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ setPersonField: setPersonFieldMock }), getDoingModuleGateway: () => ({}) } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
mock.module("../ListRuleHelper.js", { exports: { ListRuleHelper: { getPeopleIds: (...args: unknown[]) => getPeopleIdsMock(...args) } } });
mock.module("../index.js", { exports: { Environment: {}, UserHelper: {} } });

const { ListRefreshHelper } = await import("../ListRefreshHelper.js");

// A saved list's setField action goes through the same gateway call as the workflow step action,
// so "personField_<fieldId>" sets a custom field here too.
describe("ListRefreshHelper setField action", () => {
  const list: List = { id: "l1", churchId: "c1", name: "New members", actions: [{ type: "setField", field: "personField_f1", value: "True" }] };
  const repos = () => Object.assign({} as Repos, {
    listMember: { loadPersonIds: mock.fn(async () => ["p1"]), addPersonIds: mock.fn(), removePersonIds: mock.fn() },
    person: { loadByIds: mock.fn(async () => [{ id: "p2" }, { id: "p3" }]) }
  });

  beforeEach(() => {
    // jest.clearAllMocks()
    for (const fn of [setPersonFieldMock, getPeopleIdsMock, emit]) fn.mock.resetCalls();
    getPeopleIdsMock.mock.mockImplementation(async () => (["p1", "p2", "p3"]));
  });

  it("sets the custom field on each newly added person", async () => {
    setPersonFieldMock.mock.mockImplementation(async () => undefined);
    const r = repos();
    await ListRefreshHelper.refreshList(r, list);
    assertCalledWith(r.person.loadByIds, "c1", ["p2", "p3"]);
    assert.deepEqual(setPersonFieldMock.mock.calls.map((c) => c.arguments), [["c1", "p2", "personField_f1", "True"], ["c1", "p3", "personField_f1", "True"]]);
  });

  it("finishes the refresh when the field has since been deleted", async () => {
    setPersonFieldMock.mock.mockImplementation(async () => { throw new Error("Invalid person field: personField_f1"); });
    const logged = mock.method(console, "error", () => {});
    const result = await ListRefreshHelper.refreshList(repos(), list);
    assert.deepEqual(result, { added: ["p2", "p3"], removed: [] });
    assert.equal(setPersonFieldMock.mock.callCount(), 2);
    assert.equal(logged.mock.callCount(), 2);
    logged.mock.restore();
  });
});
