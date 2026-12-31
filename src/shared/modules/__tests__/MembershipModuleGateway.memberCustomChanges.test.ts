import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

const field = (keyName: string, fieldType: string, config: object | null, entityType = "person") => ({ id: keyName, entityType, keyName, name: keyName, fieldType, configJson: config ? JSON.stringify(config) : null });
const FIELDS = [
  field("size", "select", { choices: ["S", "M"], memberApp: "edit" }),
  field("skills", "multiSelect", { choices: ["Sound", "Greeting"], memberApp: "edit" }),
  field("oriented", "date", { memberApp: "view" }),
  field("secret", "text", null)
];
const loadByChurch = mock.fn(async (..._args: unknown[]) => FIELDS);
mock.module("../../infrastructure/KyselyPool.js", { exports: { KyselyPool: {} } });
mock.module("../../infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: async () => ({ customField: { loadByChurch, convertAllToModel: (rows: unknown[]) => rows } }) } } });
mock.module("../../webhooks/WebhookDispatcher.js", { exports: { WebhookDispatcher: {} } });
mock.module("../../../modules/membership/helpers/GdprErasureHelper.js", { exports: { GdprErasureHelper: {} } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: {}, PersonHelper: undefined } });

const { getMembershipModuleGateway } = await import("../MembershipModuleGateway.js");

describe("MembershipModuleGateway.keepMemberCustomChanges", () => {
  it("keeps editable fields with valid values, as stored text, and drops the rest", async () => {
    const kept = await getMembershipModuleGateway().keepMemberCustomChanges("c1", [
      { key: "size", value: "M", index: 0 },
      { key: "size", value: "XXL", index: 1 },
      { key: "skills", value: ["Sound"], index: 2 },
      { key: "oriented", value: "2026-01-01", index: 3 },
      { key: "secret", value: "x", index: 4 },
      { key: "missing", value: "x", index: 5 },
      { key: "size", value: null, index: 6 }
    ]);
    assert.deepEqual(kept, [{ key: "size", value: "M", index: 0 }, { key: "skills", value: "[\"Sound\"]", index: 2 }, { key: "size", value: "", index: 6 }]);
    assert.deepEqual(loadByChurch.mock.calls[0].arguments, ["c1", "person"]);
  });
});
