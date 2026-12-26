import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LoginUserChurch } from "../../models/index.js";
import { buildPermStrings } from "../../../../shared/auth/buildPermStrings.js";
import { UserHelper } from "../UserHelper.js";

const expand = async (contentType: string, action: string) => {
  const luc = { church: { id: "c1" }, person: { id: "p1" }, apis: [{ keyName: "MembershipApi", permissions: [{ contentType, action, contentId: null }] }] } as unknown as LoginUserChurch;
  await UserHelper.replaceDomainAdminPermissions([luc]);
  await UserHelper.replaceDomainAdminPermissions([luc]);
  return buildPermStrings(luc.apis);
};

describe("UserHelper.replaceDomainAdminPermissions", () => {
  it("gives a domain admin every permission and keeps the domain admin one, once", async () => {
    const perms = await expand("Domain", "Admin");
    assert.equal(perms.filter((p) => p === "Domain__Admin").length, 1);
    assert.equal(perms.filter((p) => p === "People__Edit").length, 1);
  });

  it("leaves everyone else alone", async () => {
    assert.deepEqual(await expand("People", "Edit"), ["People__Edit"]);
  });
});
