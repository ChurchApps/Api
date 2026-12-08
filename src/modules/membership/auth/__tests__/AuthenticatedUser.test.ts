import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import jwt from "jsonwebtoken";

mock.module("@churchapps/apihelper", { exports: { Principal: class {}, AuthenticatedUser: class {} } });
mock.module("../../models/index.js", { exports: {} });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("../../helpers/index.js", { exports: { Environment: { jwtSecret: "test-secret", jwtExpiration: "2 days" } } });
mock.module("../../../../shared/auth/buildPermStrings.js", { exports: { buildPermStrings: () => [] } });
mock.module("../../../../shared/auth/Scopes.js", { exports: { filterPermissionsByScopes: (p: unknown) => p } });

const { AuthenticatedUser } = await import("../AuthenticatedUser.js");
const { Environment } = await import("../../helpers/index.js");
import type { LoginUserChurch, User } from "../../models/index.js";

function ttlSeconds(token: string) {
  const decoded = jwt.decode(token) as jwt.JwtPayload;
  return (decoded.exp as number) - (decoded.iat as number);
}

const user: User = { id: "u1", email: "a@b.c", firstName: "A", lastName: "B" };

describe("AuthenticatedUser.getUserJwt", () => {
  it("defaults to Environment.jwtExpiration", () => {
    assert.equal(Environment.jwtExpiration, "2 days");
    assert.equal(ttlSeconds(AuthenticatedUser.getUserJwt(user)), 2 * 24 * 60 * 60);
  });

  it("honors an explicit SSO TTL", () => {
    assert.equal(ttlSeconds(AuthenticatedUser.getUserJwt(user, "10m")), 10 * 60);
  });

  it("honors an explicit impersonate TTL", () => {
    assert.equal(ttlSeconds(AuthenticatedUser.getUserJwt(user, "2 hours")), 2 * 60 * 60);
  });
});

describe("AuthenticatedUser.getCombinedApiJwt", () => {
  const userChurch = { church: { id: "c1" }, person: { id: "p1" }, groups: [], apis: [] } as LoginUserChurch;

  it("honors a numeric TTL in seconds (local 10-second JWTs)", () => {
    assert.equal(ttlSeconds(AuthenticatedUser.getCombinedApiJwt(user, userChurch, 10)), 10);
  });
});

describe("AuthenticatedUser.verifyRefreshableJwt", () => {
  const DAY = 24 * 60 * 60;
  const now = () => Math.floor(Date.now() / 1000);
  const sign = (payload: object, iat: number, lifetime: number) => jwt.sign({ ...payload, iat, exp: iat + lifetime }, "test-secret");
  const userClaims = { id: "u1", email: "a@b.c", firstName: "A", lastName: "B" };

  it("accepts an unexpired user token", () => {
    assert.equal(AuthenticatedUser.verifyRefreshableJwt(AuthenticatedUser.getUserJwt(user)).id, "u1");
  });

  it("accepts a user token that expired a few days ago (#1133)", () => {
    const token = sign(userClaims, now() - 7 * DAY, 2 * DAY);
    assert.equal(AuthenticatedUser.verifyRefreshableJwt(token).id, "u1");
  });

  it("rejects a user token past the refresh window", () => {
    assert.throws(() => AuthenticatedUser.verifyRefreshableJwt(jwt.sign({ ...userClaims }, "test-secret", { algorithm: "HS512" })));
    const token = sign(userClaims, now() - 40 * DAY, 2 * DAY);
    assert.throws(() => AuthenticatedUser.verifyRefreshableJwt(token));
  });

  it("rejects expired short-lived impersonation and SSO tokens", () => {
    assert.throws(() => AuthenticatedUser.verifyRefreshableJwt(sign(userClaims, now() - 3 * 60 * 60, 2 * 60 * 60)));
    assert.throws(() => AuthenticatedUser.verifyRefreshableJwt(sign(userClaims, now() - 20 * 60, 10 * 60)));
  });

  it("rejects an expired church token", () => {
    const token = sign({ ...userClaims, churchId: "c1", permissions: [] }, now() - 3 * DAY, 2 * DAY);
    assert.throws(() => AuthenticatedUser.verifyRefreshableJwt(token));
  });

  it("rejects a token signed with another secret", () => {
    const token = jwt.sign({ ...userClaims, iat: now() - 3 * DAY, exp: now() - DAY }, "other-secret");
    assert.throws(() => AuthenticatedUser.verifyRefreshableJwt(token));
  });
});
