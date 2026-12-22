import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import jwt from "jsonwebtoken";

mock.module("@churchapps/apihelper", { exports: { Principal: class {}, AuthenticatedUser: class {} } });
mock.module("../../models/index.js", { exports: {} });
let settingRows: { churchId: string; keyName: string; value: string }[] = [];
const fakeRepos = { setting: { loadMulipleChurches: async () => settingRows } };
mock.module("../../repositories/index.js", { exports: { Repos: class { static getCurrent() { return fakeRepos; } } } });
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

describe("AuthenticatedUser sign-in with a church token", () => {
  const DAY = 24 * 60 * 60;
  const userChurch = { church: { id: "c1" }, person: { id: "p1" }, groups: [], apis: [] } as LoginUserChurch;
  const claims = { id: "u1", churchId: "c1", permissions: [] as string[], groupIds: [] as string[] };

  it("rejects OAuth access tokens, whatever their lifetime or scopes", () => {
    for (const token of [
      AuthenticatedUser.getCombinedApiJwt(user, userChurch, 7 * DAY, ["people:read"]),
      AuthenticatedUser.getCombinedApiJwt(user, userChurch, 2 * DAY),
      AuthenticatedUser.getCombinedApiJwt(user, userChurch)
    ]) assert.throws(() => AuthenticatedUser.verifyRefreshableJwt(token));
  });

  it("rejects OAuth access tokens issued before the tokenType claim", () => {
    for (const expiresIn of [7 * DAY, 900]) assert.throws(() => AuthenticatedUser.verifyRefreshableJwt(jwt.sign(claims, "test-secret", { expiresIn })));
  });

  // B1App -> B1Admin, B1Admin -> B1App/Lessons/Transfer send the church or API token.
  it("accepts the church and API tokens our apps hand to each other, old and new", () => {
    for (const token of [
      AuthenticatedUser.getChurchJwt(user, userChurch),
      AuthenticatedUser.getApiJwt({ keyName: "MembershipApi" }, user, userChurch),
      jwt.sign(claims, "test-secret", { expiresIn: "2 days" })
    ]) assert.equal(AuthenticatedUser.verifyRefreshableJwt(token).id, "u1");
  });
});

describe("AuthenticatedUser.login with a church's own membership status (#1745)", () => {
  it("signs the base status into the token but keeps the person's own status in the response", async () => {
    settingRows = [{ churchId: "c1", keyName: "membershipStatuses", value: JSON.stringify({ custom: [{ name: "Deacon", base: "Member" }] }) }];
    const ucs = [{ church: { id: "c1", name: "Grace" }, person: { id: "p1", membershipStatus: "Deacon" }, groups: [], apis: [] }] as LoginUserChurch[];
    const result = await AuthenticatedUser.login(ucs, user);
    assert.equal(result.userChurches[0].person.membershipStatus, "Deacon");
    assert.equal((jwt.decode(result.userChurches[0].jwt) as jwt.JwtPayload).membershipStatus, "Member");
  });

  it("signs an unknown status as itself, so it passes no member check", async () => {
    settingRows = [];
    const ucs = [{ church: { id: "c1", name: "Grace" }, person: { id: "p1", membershipStatus: "Deacon" }, groups: [], apis: [] }] as LoginUserChurch[];
    const result = await AuthenticatedUser.login(ucs, user);
    assert.equal((jwt.decode(result.userChurches[0].jwt) as jwt.JwtPayload).membershipStatus, "Deacon");
  });
});
