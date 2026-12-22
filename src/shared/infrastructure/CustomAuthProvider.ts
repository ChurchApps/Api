import { stationAccess, stationMode } from "../auth/station.js";
import { withDemoChurch } from "./demo/ChurchStore.js";
import { CustomAuthProvider as BaseAuthProvider, Principal } from "@churchapps/apihelper";
import { Environment } from "../helpers/Environment.js";
import { Repos } from "../../modules/membership/repositories/index.js";
import { MembershipStatusHelper } from "../../modules/membership/helpers/MembershipStatusHelper.js";
import { UserHelper } from "../../modules/membership/helpers/index.js";
import { buildPermStrings } from "../auth/buildPermStrings.js";
import { filterPermissionsByScopes, parseScopes } from "../auth/Scopes.js";
import crypto from "crypto";
import express from "express";

/** CustomAuthProvider for monolith with module-specific logic. */
export class CustomAuthProvider extends BaseAuthProvider {
  constructor() {
    super();
  }

  protected getJwtSecret(): string {
    if (!Environment.jwtSecret) {
      console.error("🔴 CRITICAL: Environment.jwtSecret is not set when getJwtSecret() was called");
      console.error("🔴 This indicates a race condition during initialization");
      throw new Error("JWT secret not available - Environment may not be fully initialized");
    }
    return Environment.jwtSecret;
  }

  protected getJwtExpiration(): string {
    return Environment.jwtExpiration || "2 days";
  }

  protected async validateModuleAccess(token: unknown, _moduleName?: string): Promise<boolean> {
    const isValid = await this.validateToken(token);
    return isValid;
  }

  protected getMembershipApiUrl(): string {
    return Environment.membershipApi;
  }

  async validateToken(token: unknown): Promise<boolean> {
    try {
      if (!token) return false;
      if (typeof token === "string") {
        const parts = token.split(".");
        return parts.length === 3;
      }
      return !!token;
    } catch (error) {
      console.error("Token validation error:", error);
      return false;
    }
  }

  // cak_ tokens are API keys; everything else delegates to base (JWT).
  async getUser(req: express.Request, res: express.Response, next: express.NextFunction): Promise<Principal> {
    try {
      const authHeader = req.headers?.authorization;
      const token = authHeader ? authHeader.split(" ")[1] : null;
      if (token && (token.startsWith("cak_") || token.startsWith("b1s_"))) {
        return await this.getUserFromApiKey(token, req);
      }
      return await super.getUser(req, res, next);
    } catch {
      // jwt.verify throws on an invalid/expired token — treat as unauthenticated.
      return null;
    }
  }

  // Resolves cak_<prefix>.<secret> to Principal; fresh RBAC intersection per request keeps key revocable.
  private async getUserFromApiKey(token: string, req: express.Request): Promise<Principal> {
    try {
      const body = token.substring(4);
      const dotIdx = body.indexOf(".");
      if (dotIdx < 1 || dotIdx === body.length - 1) return null;
      const prefix = body.substring(0, dotIdx);
      const secret = body.substring(dotIdx + 1);

      const repos = Repos.getCurrent();
      const key = await repos.apiKey.loadByPrefix(prefix);
      if (!key || !key.hashedKey) return null;
      if (key.expiresAt && new Date(key.expiresAt) < new Date()) return null;

      // Constant-time hash comparison (prevents timing attacks).
      const actual = Buffer.from(crypto.createHash("sha256").update(secret).digest("hex"), "utf8");
      const expected = Buffer.from(key.hashedKey, "utf8");
      if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;

      if (key.scopes?.startsWith("station:") || token.startsWith("b1s_")) {
        const mode = stationMode(key.scopes);
        if (!mode || !token.startsWith("b1s_") || !stationAccess(mode, req.method, req.path)) return null;
        return await withDemoChurch(key.churchId, async () => {
          await repos.apiKey.touchLastUsed(key.id, key.churchId).catch(() => {});
          return new Principal({
            jwt: "",
            id: key.id,
            churchId: key.churchId,
            personId: "",
            apiName: "B1Station",
            tokenType: "apiKey",
            scopes: [key.scopes],
            permissions: ["Attendance__Checkin"],
            email: "",
            firstName: "",
            lastName: "",
            membershipStatus: "",
            groupIds: [],
            leaderGroupIds: []
          });
        });
      }
      return await withDemoChurch(key.churchId, async () => {
        const [apis, groupMembers, people] = await Promise.all([
          UserHelper.loadExpandedPermissions(key.userId, key.churchId, repos),
          repos.groupMember.loadForPeople([key.personId]),
          repos.person.loadByIdsOnly([key.personId])
        ]);
        const scopes = parseScopes(key.scopes);
        const permissions = filterPermissionsByScopes(buildPermStrings(apis), scopes);

        const groupIds: string[] = [];
        const leaderGroupIds: string[] = [];
        groupMembers.forEach((g) => {
          groupIds.push(g.groupId);
          if (g.leader) leaderGroupIds.push(g.groupId);
        });
        const ownStatus = people.length > 0 ? (people[0].membershipStatus || "") : "";
        // Access checks compare built-in names, so a church's own status is signed in as its base.
        const membershipStatus = MembershipStatusHelper.isBuiltIn(ownStatus) || !ownStatus
          ? ownStatus
          : MembershipStatusHelper.resolve(ownStatus, await MembershipStatusHelper.load(key.churchId, repos)) || "";

        // Throttled, fire-and-forget — never blocks or fails the request.
        repos.apiKey.touchLastUsed(key.id, key.churchId).catch(() => {});

        return new Principal({
          jwt: "",
          id: key.userId,
          churchId: key.churchId,
          personId: key.personId,
          permissions,
          tokenType: "apiKey",
          scopes,
          apiName: "",
          email: "",
          firstName: "",
          lastName: "",
          membershipStatus,
          groupIds,
          leaderGroupIds
        });
      });
    } catch (error) {
      console.error("API key authentication error:", error);
      return null;
    }
  }
}
