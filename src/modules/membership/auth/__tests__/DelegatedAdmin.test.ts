import "reflect-metadata";
import assert from "node:assert/strict";
import { it } from "node:test";
import jwt from "jsonwebtoken";
import { Principal } from "@churchapps/apihelper";
import { Environment, Permissions, UserHelper } from "../../helpers/index.js";
import { AuthenticatedUser } from "../AuthenticatedUser.js";
import type { Api, LoginUserChurch } from "../../models/index.js";
import type { Repos } from "../../repositories/index.js";

it("preserves church permissions and carries global review rights only with full delegation", async t => {
  const secret = Environment.jwtSecret;
  t.after(() => { Environment.jwtSecret = secret; });
  Environment.jwtSecret = "local-test-only";
  const base = {
    church: { id: "church", name: "Church" },
    person: { id: "person", membershipStatus: "Guest" },
    apis: [{ keyName: "MembershipApi", permissions: [{ contentType: "People", contentId: "", action: "View" }] }]
  } as LoginUserChurch;
  const global = [{ keyName: "MembershipApi", permissions: [{ contentType: "Server", contentId: "", action: "Admin" }] }] as Api[];
  const repos = { rolePermission: { loadUserPermissionInChurch: async () => structuredClone(base) } } as unknown as Repos;
  for (const { universal, scopes, review } of [
    { universal: global, scopes: [], review: true },
    { universal: [], scopes: [], review: false },
    { universal: global, scopes: ["people:read"], review: false }
  ]) {
    const apis = await UserHelper.loadExpandedPermissions("u1", "church", repos, universal);
    const token = AuthenticatedUser.getCombinedApiJwt({ id: "u1" }, { ...base, apis }, 900, scopes);
    const principal = new Principal(jwt.verify(token, Environment.jwtSecret) as jwt.JwtPayload);
    const au = new AuthenticatedUser(principal);
    assert.equal(au.checkAccess(Permissions.server.admin), review);
    assert.ok(au.permissions.includes("People__View"));
  }
});
