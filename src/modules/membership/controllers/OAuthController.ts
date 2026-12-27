import { randomBytes } from "node:crypto";
import { buildPermStrings } from "../../../shared/auth/buildPermStrings.js";
import { controller, httpPost, httpGet, requestParam, httpDelete } from "inversify-express-utils";
import express from "express";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { LoginUserChurch, OAuthClient, OAuthCode, OAuthToken, OAuthDeviceCode, OAuthRelaySession } from "../models/index.js";
import { LoginRateLimiter, MembershipStatusHelper, Permissions, PublicPersonRateLimiter, UniqueIdHelper, UserHelper } from "../helpers/index.js";
import { AuthenticatedUser } from "../auth/index.js";
import { OAuthDeviceCodeRepo, OAuthRelaySessionRepo } from "../repositories/index.js";
import { Environment } from "../../../shared/helpers/Environment.js";
import { parseScopes } from "../../../shared/auth/Scopes.js";
import { isDelegated, SESSION_REQUIRED } from "../../../shared/auth/credential.js";
import { toConnections } from "../helpers/OAuthConnectionHelper.js";
import { isAllowedSelfRegisteredRedirect, isRegisteredRedirectUri, isS256Challenge, oauthBody, verifyS256 } from "../helpers/OAuthClientHelper.js";
import { hasNonStringField } from "../helpers/StringFields.js";
import { withDemoChurch } from "../../../shared/infrastructure/demo/ChurchStore.js";

// How long a rotated refresh token keeps working, so a client that missed the rotation reply can retry (#1024).
const REFRESH_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

// Keep delegated admin consent separate from caller-provided scopes (including legacy rows).
// The server alone issues these opaque codes and refresh tokens, within the existing 64-character columns.
const adminScope = "admin:full";
const newSecret = (admin: boolean) => admin ? "adm_" + randomBytes(30).toString("hex") : UniqueIdHelper.secret();
const isAdminGrant = (scopes: string, secret: string) => scopes === adminScope && /^adm_[a-f0-9]{60}$/.test(secret);

function accessTokenTtl(admin = false): { jwtExpiresIn: number; expiresInSeconds: number } {
  const configured = Environment.oauthAccessTokenSeconds > 0 ? Environment.oauthAccessTokenSeconds : 7 * 24 * 3600;
  const seconds = admin ? Math.min(configured, 900) : configured;
  return { jwtExpiresIn: seconds, expiresInSeconds: seconds };
}

@controller("/membership/oauth")
export class OAuthController extends MembershipBaseController {

  // Membership in church 0 is the directory's global role assignment. Re-read it for
  // each exchange and rotation so a demoted admin cannot renew delegated access.
  private async grantPermissions(userId: string, churchId: string, admin: boolean) {
    if (!admin) return UserHelper.loadExpandedPermissions(userId, churchId, this.repos);
    const global = await this.repos.rolePermission.loadUserPermissionInChurch(userId, "0");
    if (!buildPermStrings(global?.apis).includes("Server__Admin")) return null;
    return UserHelper.loadExpandedPermissions(userId, churchId, this.repos, global.apis);
  }

  private async loadPersonAndGroups(churchId: string, personId: string): Promise<{ membershipStatus: string; groups: Array<{ id: string; tags: string; name: string; leader: boolean }> }> {
    return withDemoChurch(churchId, async () => {
      const people = await this.repos.person.loadByIdsOnly([personId]);
      const person = people.length > 0 ? people[0] : null;
      const allGroups = await this.repos.groupMember.loadForPeople([personId]);

      const groups: Array<{ id: string; tags: string; name: string; leader: boolean }> = [];
      allGroups.forEach((g) => {
        groups.push({ id: g.groupId, tags: g.tags, name: g.name, leader: g.leader });
      });
      return {
        membershipStatus: person?.membershipStatus || "Guest",
        groups
      };
    });
  }

  // authz-exempt: self-service — issues an auth code for the caller's own userChurch (loadByUserId(au.id, au.churchId)); user consents on their own behalf
  @httpPost("/authorize")
  public async authorize(
    req: express.Request<{}, {}, { client_id: string; redirect_uri: string; response_type: string; scope: string; delegate_admin?: boolean; state?: string; code_challenge?: string; code_challenge_method?: string }>,
    res: express.Response
  ): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (isDelegated(this.httpContext)) return this.json(SESSION_REQUIRED, 403);
      if (hasNonStringField(req.body, ["client_id", "redirect_uri"])) return this.json({ error: "invalid_request" }, 400);
      const { client_id, redirect_uri, response_type, scope, state, code_challenge, code_challenge_method } = req.body;

      const client = await this.repos.oAuthClient.loadByClientId(client_id);
      if (!client) return this.json({ error: "invalid_client" }, 400);
      if (!isRegisteredRedirectUri(client.redirectUris, redirect_uri)) return this.json({ error: "invalid_redirect_uri" }, 400);
      if (response_type !== "code") return this.json({ error: "unsupported_response_type" }, 400);
      // Clients without a secret can only prove they started the sign-in through PKCE.
      if (code_challenge) {
        if (code_challenge_method !== "S256" || !isS256Challenge(code_challenge)) return this.json({ error: "invalid_request", error_description: "code_challenge must be S256" }, 400);
      } else if (!client.clientSecret) return this.json({ error: "invalid_request", error_description: "code_challenge required" }, 400);

      // The B1 consent page posts this checkbox separately. Neither a scope in the
      // authorization URL nor requesting every advertised permission can opt in.
      if (scope != null && typeof scope !== "string") return this.json({ error: "invalid_scope" }, 400);
      if (parseScopes(scope).includes(adminScope)) return this.json({ error: "invalid_scope" }, 400);
      const admin = req.body.delegate_admin === true;
      if (admin && (!client.selfRegistered || !code_challenge || au.apiName !== "MembershipApi" || !au.checkAccess(Permissions.server.admin))) {
        return this.json({ error: "access_denied" }, 403);
      }
      const userChurch = await this.repos.userChurch.loadByUserId(au.id, au.churchId);
      if (!userChurch) return this.json({ error: "access_denied" }, 400);

      const authCode: OAuthCode = {
        userChurchId: userChurch.id,
        clientId: client.clientId,
        code: newSecret(admin),
        redirectUri: redirect_uri,
        scopes: admin ? adminScope : scope,
        codeChallenge: code_challenge || undefined,
        codeChallengeMethod: code_challenge ? "S256" : undefined,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000) // 10 minutes
      };
      await this.repos.oAuthCode.save(authCode);

      return this.json({
        code: authCode.code,
        state: state || null
      });
    });
  }

  @httpPost("/token")
  public async token(
    req: express.Request<
      {},
      {},
      {
        grant_type: string;
        code?: string;
        refresh_token?: string;
        device_code?: string;
        client_id: string;
        client_secret?: string;
        redirect_uri?: string;
        code_verifier?: string;
      }
    >,
    res: express.Response
  ): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const body = oauthBody<typeof req.body>(req);
      if (hasNonStringField(body, [
        "grant_type", "code", "refresh_token", "device_code", "client_id", "client_secret", "redirect_uri", "code_verifier"
      ])) return this.json({ error: "invalid_request" }, 400);
      const { grant_type, code, refresh_token, device_code, client_id, client_secret, redirect_uri, code_verifier } = body;

      // Device code grant type doesn't require client_secret
      if (grant_type === "urn:ietf:params:oauth:grant-type:device_code") {
        return this.handleDeviceCodeGrant(device_code, client_id, res);
      }

      // Only public (secret-less) clients may omit client_secret; if client has a secret, it must match.
      let client;
      if ((grant_type === "refresh_token" || grant_type === "authorization_code") && !client_secret) {
        client = await this.repos.oAuthClient.loadByClientId(client_id);
        if (client?.clientSecret) return this.json({ error: "invalid_client" }, 400);
      } else {
        client = await this.repos.oAuthClient.loadByClientIdAndSecret(client_id, client_secret);
      }
      if (!client) return this.json({ error: "invalid_client" }, 400);

      if (grant_type === "authorization_code") {
        if (!code) return this.json({ error: "invalid_request" }, 400);
        const authCode = await this.repos.oAuthCode.loadByCode(code);
        if (!authCode || authCode.clientId !== client.clientId) return this.json({ error: "invalid_grant" }, 400);
        if (redirect_uri && authCode.redirectUri !== redirect_uri) return this.json({ error: "invalid_grant" }, 400);
        if (authCode.codeChallenge) {
          if (!verifyS256(code_verifier, authCode.codeChallenge)) return this.json({ error: "invalid_grant", error_description: "code_verifier does not match" }, 400);
        } else if (!client.clientSecret) return this.json({ error: "invalid_grant" }, 400);

        if (authCode.expiresAt && authCode.expiresAt < new Date()) {
          await this.repos.oAuthCode.delete(authCode.id);
          return this.json({ error: "invalid_grant" }, 400);
        }
        if (!(await this.repos.oAuthCode.consume(authCode.id))) return this.json({ error: "invalid_grant" }, 400);

        const userChurch = await this.repos.userChurch.load(authCode.userChurchId);
        const user = userChurch ? (await this.repos.user.load(userChurch.userId)) : null;
        const church = userChurch ? (await this.repos.church.loadById(userChurch.churchId)) : null;
        if (!user || !church) return this.json({ error: "invalid_grant" }, 400);
        const personData = await this.loadPersonAndGroups(userChurch.churchId, userChurch.personId);
        const loginUserChurch: LoginUserChurch = {
          church: { id: church.id, name: church.name, subDomain: church.subDomain },
          person: {
            id: userChurch.personId,
            membershipStatus: personData.membershipStatus,
            name: { first: "", last: "" }
          },
          groups: personData.groups,
          apis: []
        };

        const admin = isAdminGrant(authCode.scopes, authCode.code);
        loginUserChurch.apis = await this.grantPermissions(user.id, church.id, admin);
        if (!loginUserChurch.apis) return this.json({ error: "invalid_grant" }, 400);
        await MembershipStatusHelper.applyBases([loginUserChurch], this.repos);

        const ttl = accessTokenTtl(admin);
        const token: OAuthToken = {
          clientId: client.clientId,
          userChurchId: authCode.userChurchId,
          accessToken: AuthenticatedUser.getCombinedApiJwt(user, loginUserChurch, ttl.jwtExpiresIn, admin ? [] : parseScopes(authCode.scopes)),
          refreshToken: newSecret(admin),
          scopes: authCode.scopes,
          expiresAt: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000)
        };
        await this.repos.oAuthToken.save(token);

        return this.json({
          access_token: token.accessToken,
          token_type: "Bearer",
          expires_in: ttl.expiresInSeconds,
          created_at: Math.floor(Date.now() / 1000),
          refresh_token: token.refreshToken,
          scope: token.scopes
        });
      } else if (grant_type === "refresh_token") {
        if (!refresh_token) return this.json({ error: "invalid_request" }, 400);
        const oldToken = await this.repos.oAuthToken.loadByRefreshToken(refresh_token);

        if (!oldToken || oldToken.clientId !== client.clientId) return this.json({ error: "invalid_grant" }, 400);
        if (oldToken.expiresAt && new Date(oldToken.expiresAt) < new Date()) {
          await this.repos.oAuthToken.delete(oldToken.id);
          return this.json({ error: "invalid_grant" }, 400);
        }
        // A rotated token is replayed when the client never got the reply that replaced it (a TV that lost power or
        // Wi-Fi mid-refresh). Honor it only while that replacement is unused, and drop the replacement nobody holds.
        if (oldToken.replacedById) {
          const replacement = await this.repos.oAuthToken.load(oldToken.replacedById);
          if (replacement?.replacedById) return this.json({ error: "invalid_grant" }, 400);
          if (replacement) await this.repos.oAuthToken.delete(replacement.id);
        }

        // Fetch user/church data to generate proper JWT
        const userChurch = await this.repos.userChurch.load(oldToken.userChurchId);
        const user = userChurch ? (await this.repos.user.load(userChurch.userId)) : null;
        const church = userChurch ? (await this.repos.church.loadById(userChurch.churchId)) : null;
        if (!user || !church) return this.json({ error: "invalid_grant" }, 400);
        const personData = await this.loadPersonAndGroups(userChurch.churchId, userChurch.personId);
        const loginUserChurch: LoginUserChurch = {
          church: { id: church.id, name: church.name, subDomain: church.subDomain },
          person: {
            id: userChurch.personId,
            membershipStatus: personData.membershipStatus,
            name: { first: "", last: "" }
          },
          groups: personData.groups,
          apis: []
        };

        const admin = isAdminGrant(oldToken.scopes, oldToken.refreshToken);
        loginUserChurch.apis = await this.grantPermissions(user.id, church.id, admin);
        if (!loginUserChurch.apis) return this.json({ error: "invalid_grant" }, 400);
        await MembershipStatusHelper.applyBases([loginUserChurch], this.repos);

        const ttl = accessTokenTtl(admin);
        const token: OAuthToken = {
          clientId: client.clientId,
          userChurchId: oldToken.userChurchId,
          accessToken: AuthenticatedUser.getCombinedApiJwt(user, loginUserChurch, ttl.jwtExpiresIn, admin ? [] : parseScopes(oldToken.scopes)),
          refreshToken: newSecret(admin),
          scopes: oldToken.scopes,
          planTypeId: oldToken.planTypeId,
          expiresAt: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000)
        };
        await this.repos.oAuthToken.save(token);

        // Keep the old token for one access-token lifetime instead of deleting it, so a lost reply doesn't end the pairing.
        oldToken.replacedById = token.id;
        const graceEnd = Date.now() + REFRESH_GRACE_MS;
        if (!oldToken.expiresAt || new Date(oldToken.expiresAt).getTime() > graceEnd) oldToken.expiresAt = new Date(graceEnd);
        await this.repos.oAuthToken.save(oldToken);

        return this.json({
          access_token: token.accessToken,
          token_type: "Bearer",
          created_at: Math.floor(Date.now() / 1000),
          expires_in: ttl.expiresInSeconds,
          refresh_token: token.refreshToken,
          scope: token.scopes,
          plan_type_id: token.planTypeId || undefined
        });
      } else return this.json({ error: "unsupported_grant_type" }, 400);
    });
  }

  /** Dynamic Client Registration (RFC 7591) for public clients such as claude.ai and ChatGPT MCP connectors. */
  @httpPost("/register")
  public async register(req: express.Request<{}, {}, { client_name?: string; redirect_uris?: string[]; scope?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      if (!(await PublicPersonRateLimiter.allow(this.repos, LoginRateLimiter.getClientIp(req), "", "oauth-register", 20, 60 * 60))) {
        return this.json({ error: "too_many_requests" }, 429);
      }
      const body = oauthBody<{ client_name?: string; redirect_uris?: string[]; scope?: string }>(req);
      const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
      if (redirectUris.length === 0 || redirectUris.length > 10 || !redirectUris.every(isAllowedSelfRegisteredRedirect)) {
        return this.json({ error: "invalid_redirect_uri", error_description: "redirect_uris must be https or loopback addresses" }, 400);
      }

      const name = (typeof body.client_name === "string" ? body.client_name.replace(/[\u0000-\u001f<>]/g, "").trim() : "").slice(0, 45) || "AI assistant";
      const scope = typeof body.scope === "string" ? body.scope.slice(0, 255) : "";
      // Always a public client: no secret is issued, so the token request must carry the PKCE verifier.
      const client = await this.repos.oAuthClient.save({
        name,
        clientId: UniqueIdHelper.shortId(),
        clientSecret: null,
        redirectUris: redirectUris.join("|"),
        scopes: scope,
        selfRegistered: true
      });

      return this.json({
        client_id: client.clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: name,
        redirect_uris: redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...(scope ? { scope } : {})
      }, 201);
    });
  }

  /** Device Authorization Request per RFC 8628 Section 3.1. */
  @httpPost("/device/authorize")
  public async deviceAuthorize(req: express.Request<{}, {}, { client_id: string; scope?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      if (hasNonStringField(req.body, ["client_id", "scope"])) return this.json({ error: "invalid_request" }, 400);
      const { client_id, scope } = req.body;

      if (!client_id) {
        return this.json({ error: "invalid_request", error_description: "client_id required" }, 400);
      }

      const client = await this.repos.oAuthClient.loadByClientId(client_id);
      // Self-registered clients sign in with a code and PKCE only; their names are caller-chosen.
      if (!client || client.selfRegistered) {
        return this.json({ error: "invalid_client" }, 400);
      }

      const deviceCode = OAuthDeviceCodeRepo.generateDeviceCode();
      const userCode = OAuthDeviceCodeRepo.generateUserCode();

      // 15 minutes per RFC recommendation
      const expiresIn = 900; // seconds
      const expiresAt = new Date(Date.now() + expiresIn * 1000);

      const dc: OAuthDeviceCode = {
        deviceCode,
        userCode,
        clientId: client_id,
        scopes: scope?.toString().trim() || "content offline_access",
        expiresAt,
        pollInterval: 5,
        status: "pending"
      };
      await this.repos.oAuthDeviceCode.save(dc);

      // Return per RFC 8628 Section 3.2
      return this.json({
        device_code: deviceCode,
        user_code: userCode,
        verification_uri: `${Environment.b1AdminRoot}/device`,
        verification_uri_complete: `${Environment.b1AdminRoot}/device?code=${userCode}`,
        expires_in: expiresIn,
        interval: 5
      });
    });
  }

  /** Handle device_code grant type (called from /token endpoint). */
  private async handleDeviceCodeGrant(deviceCode: string, clientId: string, _res: express.Response): Promise<unknown> {
    if (!deviceCode) {
      return this.json({ error: "invalid_request", error_description: "device_code required" }, 400);
    }

    const dc = await this.repos.oAuthDeviceCode.loadByDeviceCode(deviceCode);

    if (!dc || dc.clientId !== clientId) {
      return this.json({ error: "invalid_grant" }, 400);
    }

    if (new Date() > dc.expiresAt) {
      dc.status = "expired";
      await this.repos.oAuthDeviceCode.save(dc);
      return this.json({ error: "expired_token" }, 400);
    }

    switch (dc.status) {
      case "pending": return this.json({ error: "authorization_pending" }, 400);
      case "denied":
        await this.repos.oAuthDeviceCode.delete(dc.id);
        return this.json({ error: "access_denied" }, 400);
      case "approved":
        // Generate tokens using the stored userChurchId
        const userChurch = await this.repos.userChurch.load(dc.userChurchId);
        if (!userChurch) {
          return this.json({ error: "server_error" }, 500);
        }

        const user = await this.repos.user.load(userChurch.userId);
        const church = await this.repos.church.loadById(userChurch.churchId);
        const personData = await this.loadPersonAndGroups(userChurch.churchId, userChurch.personId);

        if (!user || !church) {
          return this.json({ error: "server_error" }, 500);
        }

        const loginUserChurch: LoginUserChurch = {
          church: { id: church.id, name: church.name, subDomain: church.subDomain },
          person: {
            id: userChurch.personId,
            membershipStatus: personData.membershipStatus,
            name: { first: "", last: "" }
          },
          groups: personData.groups,
          apis: []
        };

        loginUserChurch.apis = await UserHelper.loadExpandedPermissions(user.id, church.id, this.repos);
        await MembershipStatusHelper.applyBases([loginUserChurch], this.repos);

        const ttl = accessTokenTtl();
        const accessToken = AuthenticatedUser.getCombinedApiJwt(user, loginUserChurch, ttl.jwtExpiresIn, parseScopes(dc.scopes));
        const refreshToken = UniqueIdHelper.secret();

        const token: OAuthToken = {
          clientId: dc.clientId,
          userChurchId: dc.userChurchId,
          accessToken,
          refreshToken,
          scopes: dc.scopes,
          planTypeId: dc.planTypeId,
          expiresAt: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000)
        };
        await this.repos.oAuthToken.save(token);

        await this.repos.oAuthDeviceCode.delete(dc.id);

        return this.json({
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: ttl.expiresInSeconds,
          created_at: Math.floor(Date.now() / 1000),
          refresh_token: refreshToken,
          scope: dc.scopes,
          plan_type_id: dc.planTypeId || undefined
        });

      default:
        return this.json({ error: "server_error" }, 500);
    }
  }

  /** Get pending device code info for admin approval UI. */
  @httpGet("/device/pending/:userCode")
  public async getPendingDevice(@requestParam("userCode") userCode: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (_au) => {
      const dc = await this.repos.oAuthDeviceCode.loadByUserCode(userCode);

      if (!dc) {
        return this.json({ error: "not_found" }, 404);
      }

      // Return limited info for security
      return this.json({
        userCode: dc.userCode,
        clientId: dc.clientId,
        scopes: dc.scopes,
        expiresIn: Math.max(0, Math.floor((dc.expiresAt.getTime() - Date.now()) / 1000))
      });
    });
  }

  /** Approve device authorization (called from admin UI). */
  @httpPost("/device/approve")
  public async approveDevice(req: express.Request<{}, {}, { user_code: string; church_id: string; plan_type_id?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (isDelegated(this.httpContext)) return this.json(SESSION_REQUIRED, 403);
      if (hasNonStringField(req.body, ["user_code", "church_id"])) return this.json({ error: "invalid_request" }, 400);
      const { user_code, church_id, plan_type_id } = req.body;

      const dc = await this.repos.oAuthDeviceCode.loadByUserCode(user_code);

      if (!dc || new Date(dc.expiresAt) < new Date()) {
        return this.json({ error: "invalid_code", message: "Code not found or expired" }, 400);
      }

      // Verify user has access to the selected church
      const userChurch = await this.repos.userChurch.loadByUserId(au.id, church_id);
      if (!userChurch) {
        return this.json({ error: "access_denied", message: "No access to selected church" }, 403);
      }

      // Approve the device code
      dc.status = "approved";
      dc.approvedByUserId = au.id;
      dc.userChurchId = userChurch.id;
      dc.churchId = church_id;
      dc.planTypeId = plan_type_id || undefined;
      await this.repos.oAuthDeviceCode.save(dc);

      return this.json({ success: true, message: "Device authorized successfully" });
    });
  }

  /** Deny device authorization. */
  // authz-exempt: open to any authenticated user — only marks a pending device code "denied" (blocks pairing); no data access or escalation, holder of the on-screen user_code may decline
  @httpPost("/device/deny")
  public async denyDevice(req: express.Request<{}, {}, { user_code: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (_au) => {
      if (hasNonStringField(req.body, ["user_code"])) return this.json({ error: "invalid_request" }, 400);
      const { user_code } = req.body;

      const dc = await this.repos.oAuthDeviceCode.loadByUserCode(user_code);

      if (!dc || new Date(dc.expiresAt) < new Date()) {
        return this.json({ error: "invalid_code" }, 400);
      }

      dc.status = "denied";
      await this.repos.oAuthDeviceCode.save(dc);

      return this.json({ success: true });
    });
  }

  /** Create relay session for external OAuth providers; TV app receives sessionCode to poll for auth code. */
  @httpPost("/relay/sessions")
  public async createRelaySession(req: express.Request<{}, {}, { provider: string; codeChallenge?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const { provider, codeChallenge } = req.body || {};
      if (!provider) return this.json({ error: "invalid_request", error_description: "provider is required" }, 400);
      const challengeOk = typeof codeChallenge === "string" && /^[A-Za-z0-9\-_]{43,128}$/.test(codeChallenge);
      if (codeChallenge != null && codeChallenge !== "" && !challengeOk) return this.json({ error: "invalid_request", error_description: "codeChallenge must be a PKCE S256 challenge" }, 400);

      const sessionCode = OAuthRelaySessionRepo.generateSessionCode();
      const expiresIn = 900; // 15 minutes
      const expiresAt = new Date(Date.now() + expiresIn * 1000);
      const redirectUri = `${Environment.membershipApi}/oauth/relay/callback`;
      // Challenge rides in redirectUri (varchar 512) so confidential exchanges can check PKCE without a new column.
      const session: OAuthRelaySession = {
        sessionCode,
        provider,
        redirectUri: challengeOk ? `${redirectUri}\n${codeChallenge}` : redirectUri,
        status: "pending",
        expiresAt
      };
      await this.repos.oAuthRelaySession.save(session);

      return this.json({
        sessionCode,
        redirectUri,
        expiresIn,
        interval: 5
      });
    });
  }

  /** Poll relay session for auth code; returns "pending" or "completed" with authCode. */
  @httpGet("/relay/sessions/:sessionCode")
  public async getRelaySession(@requestParam("sessionCode") sessionCode: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const session = await this.repos.oAuthRelaySession.loadBySessionCode(sessionCode);
      if (!session) {
        return this.json({ error: "not_found" }, 404);
      }

      if (session.status === "completed" && session.authCode) {
        // Return the code and clean up
        const authCode = session.authCode;
        await this.repos.oAuthRelaySession.delete(session.id);
        return this.json({ status: "completed", authCode });
      }

      return this.json({
        status: session.status,
        expiresIn: Math.max(0, Math.floor((session.expiresAt.getTime() - Date.now()) / 1000))
      });
    });
  }

  /** OAuth callback from external provider; stores code and shows HTML confirmation. */
  @httpGet("/relay/callback")
  public async relayCallback(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const code = req.query.code as string;
      const sessionCode = req.query.state as string;
      const error = req.query.error as string;

      if (error) {
        res.setHeader("Content-Type", "text/html");
        return res.send(this.relayCallbackHtml("Authorization Error", `The provider returned an error: ${error}. You can close this page.`));
      }

      if (!code || !sessionCode) {
        res.setHeader("Content-Type", "text/html");
        return res.send(this.relayCallbackHtml("Error", "Missing authorization code or session. Please close this page and start the sign-in again."));
      }

      const session = await this.repos.oAuthRelaySession.loadBySessionCode(sessionCode);
      if (!session || session.status !== "pending") {
        res.setHeader("Content-Type", "text/html");
        return res.send(this.relayCallbackHtml("Sign-In Link Expired", "This sign-in link has expired. Please start the sign-in again from the app."));
      }

      session.authCode = code;
      session.status = "completed";
      await this.repos.oAuthRelaySession.save(session);

      res.setHeader("Content-Type", "text/html");
      return res.send(this.relayCallbackHtml("Success!", "Authorization complete. You can close this page and return to the app."));
    });
  }

  private escapeHtml(value: unknown): string {
    if (value === null || value === undefined) return "";
    return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  private relayCallbackHtml(title: string, message: string): string {
    const safeTitle = this.escapeHtml(title);
    const safeMessage = this.escapeHtml(message);
    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeTitle}</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#1a0f17;color:#fff}
.card{text-align:center;padding:40px;border-radius:12px;background:rgba(255,255,255,0.05);max-width:400px}
h1{font-size:24px;margin-bottom:16px}p{color:rgba(255,255,255,0.7);line-height:1.5}</style>
</head><body><div class="card"><h1>${safeTitle}</h1><p>${safeMessage}</p></div></body></html>`;
  }

  // Connected Apps screen in B1Admin Settings
  @httpGet("/connections")
  public async getConnections(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit) && !au.checkAccess(Permissions.server.admin)) return this.json({}, 401);
      const userChurch = await this.repos.userChurch.loadByUserId(au.id, au.churchId);
      if (!userChurch) return [];
      return toConnections(await this.repos.oAuthToken.loadForUser(userChurch.id));
    });
  }

  // Token can only be revoked by the user it belongs to
  @httpDelete("/connections/:id")
  public async deleteConnection(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit) && !au.checkAccess(Permissions.server.admin)) return this.json({}, 401);
      const token = await this.repos.oAuthToken.load(id);
      if (!token) return this.json({}, 404);
      const userChurch = await this.repos.userChurch.loadByUserId(au.id, au.churchId);
      if (!userChurch || token.userChurchId !== userChurch.id) return this.json({}, 403);
      await this.repos.oAuthToken.deleteWithPredecessors(id);
      return this.json({}, 200);
    });
  }

  @httpGet("/clients")
  public async getClients(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.json({}, 401);
      return await this.repos.oAuthClient.loadAll();
    });
  }

  @httpGet("/clients/clientId/:clientId")
  public async getClientByClientId(@requestParam("clientId") clientId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (_au) => {
      const result = await this.repos.oAuthClient.loadByClientId(clientId);
      if (!result) return this.json({}, 404);
      result.clientSecret = null;
      return result;
    });
  }

  @httpGet("/clients/:id")
  public async getClient(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.json({}, 401);
      return await this.repos.oAuthClient.load(id);
    });
  }

  @httpPost("/clients")
  public async saveClient(req: express.Request<{}, {}, OAuthClient>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.json({}, 401);
      return await this.repos.oAuthClient.save(req.body);
    });
  }

  @httpDelete("/clients/:id")
  public async deleteClient(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.json({}, 401);
      await this.repos.oAuthClient.delete(id);
      return this.json({}, 200);
    });
  }
}
