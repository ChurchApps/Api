import { localDirectory } from "../../../shared/infrastructure/localSQLite.js";
import { reactivateChurch } from "../../../shared/infrastructure/demo/churchArchive.js";
import { inPilot, withPilotIdentity } from "../../../shared/infrastructure/demo/productionPilot.js";
import { demoStore, withIronwoodLogin } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { controller, httpDelete, httpGet, httpPost } from "inversify-express-utils";
import express from "express";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { body, oneOf, validationResult, CustomSanitizer } from "express-validator";
import { LoginSelection, LoginRequest, User, ResetPasswordRequest, LoadCreateUserRequest, RegisterUserRequest, EmailPassword, NewPasswordRequest, LoginUserChurch, Person } from "../models/index.js";
import { AuthenticatedUser } from "../auth/index.js";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { AuthGuidHelper, UserHelper, UserChurchHelper, UniqueIdHelper, Environment, Permissions, AuditLogHelper, LoginRateLimiter, MauticHelper, ChurchHelper, PublicPersonRateLimiter } from "../helpers/index.js";
import { EveryonePermissionHelper } from "../helpers/EveryonePermissionHelper.js";
import { MembershipStatusHelper } from "../helpers/MembershipStatusHelper.js";
import { ArrayHelper } from "@churchapps/apihelper";
import { TransactionalEmailHelper } from "../../../shared/helpers/TransactionalEmailHelper.js";
import { MfaHelper } from "../helpers/MfaHelper.js";
import { hasNonStringField } from "../helpers/StringFields.js";
import { isDelegated, SESSION_REQUIRED } from "../../../shared/auth/credential.js";

const emailPasswordValidation = [
  body("email").isEmail().trim().normalizeEmail({ gmail_remove_dots: false }).withMessage("enter a valid email address"),
  body("password").isLength({ min: 6 }).withMessage("must be at least 6 chars long")
];

const loadOrCreateValidation = [
  oneOf([
    [
      body("userEmail").exists().isEmail().withMessage("enter a valid email address").trim().normalizeEmail({ gmail_remove_dots: false }),
      body("firstName").exists().withMessage("enter first name").not().isEmpty().trim().escape(),
      body("lastName").exists().withMessage("enter last name").not().isEmpty().trim().escape()
    ],
    body("userId").exists().withMessage("enter userId").isString()
  ])
];

const registerValidation = [
  oneOf([
    [
      body("email").exists().isEmail().withMessage("enter a valid email address").trim().normalizeEmail({ gmail_remove_dots: false }),
      body("firstName").exists().withMessage("enter first name").not().isEmpty().trim().escape(),
      body("lastName").exists().withMessage("enter last name").not().isEmpty().trim().escape()
    ]
  ])
];

const setDisplayNameValidation = [
  body("userId").optional().isString(),
  body("firstName").exists().withMessage("enter first name").not().isEmpty().trim().escape(),
  body("lastName").exists().withMessage("enter last name").not().isEmpty().trim().escape()
];

const updateEmailValidation = [body("userId").optional().isString(), body("code").optional().isString().isLength({ min: 6, max: 6 }).withMessage("enter a 6-digit code"), body("email").isEmail().trim().normalizeEmail({ gmail_remove_dots: false }).withMessage("enter a valid email address")];

const REGISTER_MAX_PER_IP = 20;
const INVITES_PER_ADDRESS = 5;
const INVITES_PER_CHURCH = 300;
const REGISTER_MIN_FILL_MS = 2000;
const CHECK_EMAIL_MAX_PER_IP = 60;
const VERIFICATION_CODE_TTL_MS = 15 * 60 * 1000;
const VERIFICATION_MAX_ATTEMPTS = 5;
// Sign-in codes share the users.verification* slot with reset codes; the prefix keeps each usable only on its own endpoint.
const LOGIN_CODE_PREFIX = "login:";
// An email-change code also names the address it was sent to, so it can't confirm a different one.
const EMAIL_CODE_PREFIX = "email:";
const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
const CODE_ISSUE_BUCKET = "forgot:";
const CODE_VERIFY_BUCKET = "verify:";
const EMAIL_CHANGE_BUCKET = "emailchange:";

// A throwaway hash at the same cost factor as real passwords. Compared against when the email is
// unknown so both failure paths burn the same bcrypt time and cannot be told apart by response time.
const TIMING_EQUALIZER_HASH = "$2a$10$EIDWkbY3nzGaFR.cML8bBuI7fFECgvh7y93pqA6uT.8KrdHHy.Kma";

// Runs before normalizeEmail and keeps the address as typed. Staff-invited and Google/Microsoft accounts are
// stored that way (plus-tags and googlemail.com intact), so the canonical form alone never finds them.
const keepTypedEmail: CustomSanitizer = (value, { req }) => {
  req.typedEmail = (value || "").toString().trim().toLowerCase();
  return value;
};

/** The rate-limit bucket an attempt belongs to: the account being targeted, if we can name one. */
function loginAccountKey(body: { email?: string; authGuid?: string }): string {
  const email = (body?.email || "").toString().trim().toLowerCase();
  if (email) return email;
  return body?.authGuid ? "guid:" + body.authGuid : "";
}

function generateVerificationCode(): string {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
}

@controller("/membership/users")
export class UserController extends MembershipBaseController {
  @httpPost("/login")
  public async login(req: express.Request<{}, {}, LoginRequest>, res: express.Response): Promise<unknown> {
    // Ensure repositories are hydrated for anonymous access routes
    return this.actionWrapperAnon(req, res, async () => {
      try {
        if (hasNonStringField(req.body, ["password", "authGuid", "jwt", "mfaToken", "mfaCode"])) return this.json({ errors: ["Invalid request"] }, 400);
        const ip = AuditLogHelper.getClientIp(req);
        // A jwt refresh is already-proven identity, so it is not a credential guess and is not throttled.
        const isJwtRefresh = req.body.jwt !== undefined && req.body.jwt !== "";
        const isMfaStep = !isJwtRefresh && !!req.body.mfaToken;
        const mfaUserId = isMfaStep ? MfaHelper.verifyLoginToken(req.body.mfaToken) : null;
        const rateLimitIp = LoginRateLimiter.getClientIp(req);
        const account = isMfaStep ? "mfa:" + (mfaUserId || "invalid") : loginAccountKey(req.body);
        const accountMax = isMfaStep ? LoginRateLimiter.maxPerAccountStrict : LoginRateLimiter.maxPerAccount;
        if (!isJwtRefresh && !(await LoginRateLimiter.allow(this.repos, rateLimitIp, account, accountMax))) {
          return this.json({ errors: ["Too many requests"] }, 429);
        }

        let user: User = null;
        if (isJwtRefresh) {
          user = await AuthenticatedUser.loadUserByJwt(req.body.jwt, this.repos);
        } else if (isMfaStep) {
          if (mfaUserId && (await MfaHelper.verifyCode(this.repos, mfaUserId, req.body.mfaCode))) user = await this.repos.user.load(mfaUserId);
        } else if (req.body.authGuid !== undefined && req.body.authGuid !== "") {
          user = await this.repos.user.loadByAuthGuid(req.body.authGuid);
          if (user !== null) user = await this.consumeLoginGuid(user, req.body.authGuid);
        } else {
          const email = typeof req.body.email === "string" ? req.body.email.trim() : "";
          const found = email ? await this.repos.user.loadByEmail(email) : null;
          // Always run exactly one compare, even when the email is unknown, so the two failures cost the same.
          const passwordMatched = bcrypt.compareSync(req.body.password || "", found?.password?.toString() || TIMING_EQUALIZER_HASH);
          user = found !== null && passwordMatched ? found : null;
        }

        if (user === null) {
          if (!isJwtRefresh) await LoginRateLimiter.recordFailure(this.repos, rateLimitIp, account);
          const failEmail = req.body.email || (req.body.authGuid && "(link)") || (isMfaStep ? "(2fa)" : "(jwt)");
          AuditLogHelper.logLogin(this.repos, "", mfaUserId || "", false, ip, { email: failEmail, reason: isMfaStep ? "Invalid two-factor code" : "Invalid Credentials" });
          return this.denyAccess([isMfaStep ? "Invalid code" : "Login failed"]);
        } else if (!isJwtRefresh && !isMfaStep && (await this.repos.userMfa.isEnabled(user.id))) {
          await LoginRateLimiter.clearFailures(this.repos, account, rateLimitIp);
          return this.json({ mfaRequired: true, mfaToken: MfaHelper.createLoginToken(user.id) }, 200);
        } else {
          return await this.completeLogin(user, req.body.appName, ip, isJwtRefresh ? null : async () => LoginRateLimiter.clearFailures(this.repos, account, rateLimitIp), {}, req.body);
        }
      } catch (e) {
        if (Environment.currentEnvironment === "dev") {
          throw e;
        }
        this.logger.error(e);
        return this.error(["Unexpected error"]);
      }
    });
  }

  /** The response every successful sign-in returns, whichever credential proved it. */
  private async completeLogin(user: User, appName: string, ip: string, onSuccess: (() => Promise<void>) | null, auditDetails: object = {}, selection?: LoginSelection): Promise<unknown> {
    return withPilotIdentity(user.id, () => withIronwoodLogin(user.id, () => this.finishLogin(user, appName, ip, onSuccess, auditDetails, selection)));
  }

  private async finishLogin(user: User, appName: string, ip: string, onSuccess: (() => Promise<void>) | null, auditDetails: object, selection?: LoginSelection): Promise<unknown> {
    const unavailableChurchIds: string[] = [];
    const incompleteRoleLookups = new Set<string>();
    const selected = demoStore()?.sqliteDirectory && selection?.churchMode === "selected"
      ? (typeof selection.churchId === "string" ? selection.churchId : "") : undefined;
    const userChurches = await this.getUserChurches(user.id, unavailableChurchIds, incompleteRoleLookups, selected);
    const churchesOnly = userChurches.map((uc) => uc.church);
    const store = demoStore();
    if (!store) await ChurchHelper.appendLogos(churchesOnly);
    userChurches.forEach((uc) => {
      const foundChurch = ArrayHelper.getOne(churchesOnly, "id", uc.church.id);
      uc.church.settings = foundChurch?.settings || [];
    });

    // Only mint credentials for resolved churches. A requested ID never creates a link.
    const resolved = userChurches.filter(uc => !uc.deferred);
    // Only a verified, resolved membership can promote a cold file. A church
    // picker, an untrusted requested id or a public logo lookup cannot.
    if (store?.sqliteDirectory) {
      const active = selected ? resolved.find(uc => uc.church.id === selected) : resolved.length === 1 ? resolved[0] : undefined;
      if (active) await reactivateChurch(store, active.church.id);
    }
    const result = store ? await AuthenticatedUser.login(resolved, user, true) : await AuthenticatedUser.login(userChurches, user);
    if (result === null) return this.denyAccess(["No permissions"]);
    user.lastLogin = new Date();
    await this.repos.user.recordLogin(user.id, user.lastLogin);
    if (!inPilot()) MauticHelper.trackLogin(user.email, appName).catch(() => {});
    if (selected !== undefined) result.userChurches = userChurches;
    const selectedChurch = resolved[0] ?? userChurches[0];
    const audit = selectedChurch && AuditLogHelper.logLogin(this.repos, selectedChurch.church.id, user.id, true, ip, { email: user.email, ...auditDetails });
    // The audit insert and clearing account limits are independent. Wait for both
    // on the SQLite directory so Lambda cannot freeze a pending church lookup.
    await Promise.all([onSuccess?.(), store?.sqliteDirectory ? audit : undefined]);
    const availability = {
      ...(unavailableChurchIds.length ? { unavailableChurchIds } : {}),
      ...(incompleteRoleLookups.size ? { incompleteChurchRoleLookup: true } : {})
    };
    return this.json({ ...result, ...availability }, 200);
  }

  @httpPost("/requestLoginCode", body("email").isEmail().customSanitizer(keepTypedEmail).trim().normalizeEmail({ gmail_remove_dots: false }).withMessage("enter a valid email address"))
  public async requestLoginCode(req: express.Request<{}, {}, { email: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
        if (!Environment.isMailConfigured) return res.status(400).json({ errors: ["Email is not configured on this server."], mailConfigured: false });

        const rateLimitIp = LoginRateLimiter.getClientIp(req);
        const account = CODE_ISSUE_BUCKET + (req.body.email || "").toString().trim().toLowerCase();
        if (!(await LoginRateLimiter.allow(this.repos, rateLimitIp, account, LoginRateLimiter.maxPerAccountStrict))) return this.json({ errors: ["Too many requests"] }, 429);
        await LoginRateLimiter.recordFailure(this.repos, rateLimitIp, account);

        const user = await this.loadByTypedEmail(req, req.body.email);
        if (user !== null) {
          const code = generateVerificationCode();
          await this.repos.user.updateVerification(user.id, LOGIN_CODE_PREFIX + bcrypt.hashSync(code, 10), new Date(Date.now() + LOGIN_CODE_TTL_MS));
          await UserHelper.sendLoginCodeEmail(user.email, code);
          AuditLogHelper.log(this.repos, "", user.id, "security", "login_code_requested", "user", user.id, { email: user.email }, AuditLogHelper.getClientIp(req));
        }
        // Same answer for unknown addresses, so this cannot be used to find out who has an account.
        return this.json({ emailed: true }, 200);
      } catch (e) {
        if (Environment.currentEnvironment === "dev") throw e;
        this.logger.error(e);
        return this.error(["Unexpected error"]);
      }
    });
  }

  @httpPost("/loginWithCode", body("email").isEmail().customSanitizer(keepTypedEmail).trim().normalizeEmail({ gmail_remove_dots: false }).withMessage("enter a valid email address"), body("code").isString().isLength({ min: 6, max: 6 }).withMessage("enter a 6-digit code"))
  public async loginWithCode(req: express.Request<{}, {}, LoginSelection & { email: string; code: string; appName?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

        // Shares the reset-code bucket, so alternating the two endpoints cannot double the guess budget.
        const rateLimitIp = LoginRateLimiter.getClientIp(req);
        const account = CODE_VERIFY_BUCKET + (req.body.email || "").toString().trim().toLowerCase();
        if (!(await LoginRateLimiter.allow(this.repos, rateLimitIp, account, LoginRateLimiter.maxPerAccountStrict))) return this.json({ errors: ["Too many requests"] }, 429);

        const ip = AuditLogHelper.getClientIp(req);
        const user = await this.loadByTypedEmail(req, req.body.email);
        const stored = user?.verificationCode || "";
        const isLive = !!user && stored.startsWith(LOGIN_CODE_PREFIX) && !!user.verificationExpires && new Date(user.verificationExpires).getTime() >= Date.now();
        let attemptsOk = false;
        if (isLive) {
          attemptsOk = (await this.repos.user.incrementVerificationAttempts(user.id)) <= VERIFICATION_MAX_ATTEMPTS;
          if (!attemptsOk) {
            await this.repos.user.clearVerification(user.id);
            AuditLogHelper.log(this.repos, "", user.id, "security", "verification_locked", "user", user.id, { email: user.email }, ip);
          }
        }
        // One bcrypt compare on every path (unknown email, no code, expired, locked), so failures cost the same.
        const matched = await bcrypt.compare(req.body.code || "", isLive && attemptsOk ? stored.slice(LOGIN_CODE_PREFIX.length) : TIMING_EQUALIZER_HASH);
        const consumed = isLive && attemptsOk && matched && (await this.repos.user.consumeVerification(user.id, stored));
        if (!consumed) {
          await LoginRateLimiter.recordFailure(this.repos, rateLimitIp, account);
          AuditLogHelper.logLogin(this.repos, "", user?.id || "", false, ip, { email: req.body.email, reason: "Invalid sign-in code" });
          return this.json({ errors: ["Invalid or expired code"] }, 400);
        }

        await LoginRateLimiter.clearFailures(this.repos, account, rateLimitIp);
        // A code proves the mailbox, not the second factor: MFA accounts get the same challenge as a password login.
        if (await this.repos.userMfa.isEnabled(user.id)) return this.json({ mfaRequired: true, mfaToken: MfaHelper.createLoginToken(user.id) }, 200);
        return await this.completeLogin(user, req.body.appName, ip, null, { method: "emailCode" }, req.body);
      } catch (e) {
        if (Environment.currentEnvironment === "dev") throw e;
        this.logger.error(e);
        return this.error(["Unexpected error"]);
      }
    });
  }

  // Burns the login guid before anything else awaits, so a concurrent request can never observe it as unused.
  // The swap is a single conditional UPDATE, so exactly one of N racing requests wins and the rest are denied.
  private async consumeLoginGuid(user: User, rawGuid: string): Promise<User> {
    if (!AuthGuidHelper.canLogin(user.authGuid)) return null;
    const marked = AuthGuidHelper.markLoginUsed(user.authGuid, rawGuid);
    if (!(await this.repos.user.consumeAuthGuid(user.id, user.authGuid, marked))) return null;
    user.authGuid = marked;
    return user;
  }

  private async getUserChurches(id: string, unavailableChurchIds: string[] = [], incompleteRoleLookups = new Set<string>(), selected?: string): Promise<LoginUserChurch[]> {
    const store = demoStore();
    const LoginReader = store?.sqliteDirectory ? (await import("../repositories/LoginQueries.js")).LoginChurchReader : undefined;
    const directoryPersonIds = new Map<string, string>();
    const links = store && this.repos.church.loadForUser(id, false).then(churches => {
      for (const uc of churches) {
        if (!("directoryPersonId" in uc)) continue;
        const candidate = uc.directoryPersonId ?? "";
        const prior = directoryPersonIds.get(uc.church.id);
        directoryPersonIds.set(uc.church.id, prior === undefined || prior === candidate ? candidate : "");
      }
      return churches;
    });
    const login = LoginReader ? new LoginReader(links, directoryPersonIds, selected) : undefined;
    const [roleUserChurches, userChurches] = store
      ? await Promise.all([this.repos.rolePermission.loadForUser(id, true, incompleteRoleLookups, login), links])
      : [await this.repos.rolePermission.loadForUser(id, true), await this.repos.church.loadForUser(id)] as const;
    userChurches.forEach((uc) => {
      const existing = ArrayHelper.getOne(roleUserChurches, "church.id", uc.church.id);
      if (!existing) roleUserChurches.push(store ? { church: uc.church, person: uc.person, apis: uc.apis } : uc);
      else if (!existing.person?.id && uc.person?.id) existing.person = uc.person;
    });

    const peopleIds: string[] = [];
    roleUserChurches.forEach((uc) => {
      if (uc.person?.id) peopleIds.push(uc.person.id);
    });

    const [allPeople, allGroups] = peopleIds.length === 0 ? [[], []] : store
      ? await Promise.all([this.repos.person.loadByIdsOnly(peopleIds), this.repos.groupMember.loadForPeople(peopleIds)])
      : [await this.repos.person.loadByIdsOnly(peopleIds), await this.repos.groupMember.loadForPeople(peopleIds)];
    roleUserChurches.forEach((uc) => {
      const person = uc.person?.id ? ArrayHelper.getOne(allPeople, "id", uc.person.id) : null;
      if (person?.removed) {
        uc.person = { id: "", membershipStatus: "" };
      } else if (person) {
        uc.person.membershipStatus = person.membershipStatus;
      }
      const groups = uc.person?.id ? ArrayHelper.getAll(allGroups, "personId", uc.person.id) : [];
      uc.groups = [];
      // PASS groupId TO ID FIELD. OR CREATE NEW groupId FIELD.
      groups.forEach((g) => uc.groups.push({ id: g.groupId, tags: g.tags, name: g.name, leader: g.leader }));
    });

    await UserHelper.replaceDomainAdminPermissions(roleUserChurches);
    if (store) {
      const directoryChurches: LoginUserChurch[] = [];
      // Each linked church's person, permissions and logo must come from its assigned backend.
      await Promise.all(roleUserChurches.map(async (uc) => {
        const churchId = uc.church.id;
        if (incompleteRoleLookups.has(churchId)) {
          unavailableChurchIds.push(churchId);
          return;
        }
        if (login && !login.wants(churchId)) {
          // The previous profile ID is needed to redirect self-profile links on switch.
          uc.deferred = true;
          uc.church = { id: churchId, name: uc.church.name, subDomain: uc.church.subDomain };
          uc.apis = [];
          uc.person = { id: directoryPersonIds.get(churchId) || "" };
          return;
        }
        const existing = login?.results.get(churchId);
        let sqlite = !!existing;
        try {
          const hydrate = async () => {
            sqlite = !!existing || store.current()?.sqlite;
            if (!sqlite) {
              directoryChurches.push(uc);
              return;
            }
            const personId = directoryPersonIds.get(churchId);
            const logoKeys = ["logoLight", "logoDark"];
            const snapshot = existing ?? (login && await login.read(churchId));
            const [details, settings] = snapshot ? [snapshot.details, snapshot.settings] : await Promise.all([
              personId ? this.repos.person.loadLoginPerson(churchId, personId) : null,
              this.repos.setting.loadMulipleChurches(personId ? [...logoKeys, MembershipStatusHelper.SETTING_KEY] : logoKeys, [churchId])
            ]);
            uc.person = details?.person ?? { id: "" };
            uc.groups = details?.groups ?? [];
            uc.actFor = details?.actFor ?? [];
            uc.church.settings = settings.filter((setting) => logoKeys.includes(setting.keyName));
            if (details?.person.membershipStatus && !MembershipStatusHelper.isBuiltIn(details.person.membershipStatus)) {
              const config = settings.find((setting) => setting.keyName === MembershipStatusHelper.SETTING_KEY)?.value;
              uc.person.membershipStatusBase = MembershipStatusHelper.resolve(uc.person.membershipStatus, MembershipStatusHelper.parse(config));
            }
            await EveryonePermissionHelper.apply([uc], this.repos, true, snapshot?.everyone);
          };
          if (existing) await hydrate();
          else await store.run(churchId, hydrate);
        } catch (error) {
          if (!sqlite) throw error;
          unavailableChurchIds.push(churchId);
          console.warn("Skipped unavailable demo church during login", { userId: id, churchId });
        }
      }));
      await EveryonePermissionHelper.apply(directoryChurches, this.repos);
      await ChurchHelper.appendLogos(directoryChurches.map((uc) => uc.church));
    } else {
      await EveryonePermissionHelper.apply(roleUserChurches, this.repos);
    }

    const availableChurches = roleUserChurches.filter((uc) => !unavailableChurchIds.includes(uc.church.id));
    UserHelper.addAllReportingPermissions(availableChurches.filter(uc => !uc.deferred));
    return availableChurches;
  }

  @httpPost("/verifyCredentials", ...emailPasswordValidation)
  public async verifyCredentials(req: express.Request<{}, {}, EmailPassword>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
          return res.status(400).json({ errors: errors.array() });
        }

        const rateLimitIp = LoginRateLimiter.getClientIp(req);
        const account = loginAccountKey(req.body);
        if (!(await LoginRateLimiter.allow(this.repos, rateLimitIp, account))) return this.json({ errors: ["Too many requests"] }, 429);

        const user = await this.repos.user.loadByEmail(req.body.email);
        // One compare either way: an unknown email must not answer faster than a wrong password.
        const passwordMatched = bcrypt.compareSync(req.body.password || "", user?.password?.toString() || TIMING_EQUALIZER_HASH);
        if (user === null || !passwordMatched) {
          await LoginRateLimiter.recordFailure(this.repos, rateLimitIp, account);
          return this.denyAccess(["Login failed"]);
        }
        await LoginRateLimiter.clearFailures(this.repos, account, rateLimitIp);
        const userChurches = await this.repos.rolePermission.loadForUser(user.id, false);
        const churchNames = userChurches.map((uc) => uc.church.name);

        return this.json({ churches: churchNames }, 200);
      } catch (e) {
        if (Environment.currentEnvironment === "dev") {
          throw e;
        }
        this.logger.error(e);
        return this.error(["Unexpected error"]);
      }
    });
  }

  // authz-exempt: open to any authenticated user — onboarding helper; provisions an inert user (random temp password, email-verification required) and returns no credentials (password nulled)
  @httpPost("/loadOrCreate", ...loadOrCreateValidation)
  public async loadOrCreate(req: express.Request<{}, {}, LoadCreateUserRequest>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

      const { userId, userEmail, firstName, lastName } = req.body;
      const isServerAdmin = !!(au?.id && au.checkAccess(Permissions.server.admin));
      const isStaff = isServerAdmin || !!(au?.id && (au.checkAccess(Permissions.people.edit) || au.checkAccess(Permissions.roles.edit)));

      if (userId) {
        const allowed = au?.id === userId || isServerAdmin || (isStaff && (await this.userInChurch(userId, au.churchId)));
        if (!allowed) return this.json({}, 401);
        const existing = await this.repos.user.load(userId);
        if (!existing) return this.json({}, 404);
        return this.json(this.publicUser(existing), 200);
      }

      const rateLimitIp = LoginRateLimiter.getClientIp(req);
      const account = (userEmail || "").toString().trim().toLowerCase();
      if (!(await LoginRateLimiter.allow(this.repos, rateLimitIp, account))) return this.json({ errors: ["Too many requests"] }, 429);
      if (!isStaff && !(await PublicPersonRateLimiter.allow(this.repos, rateLimitIp, "users", "loadOrCreate"))) return this.json({ errors: ["Too many requests"] }, 429);

      let user = await this.repos.user.loadByEmail(userEmail);
      let isNewUser = false;

      if (!user) {
        isNewUser = true;
        user = { email: userEmail, firstName, lastName };
        user.registrationDate = new Date();
        user.lastLogin = user.registrationDate;
        const tempPassword = UniqueIdHelper.secret();
        user.password = bcrypt.hashSync(tempPassword, 10);
        user = await this.repos.user.save(user);

        // No mail here: nobody on this path asked for an account. Admins send the invite explicitly
        // via /users/sendInviteEmail, and self-service signup goes through /users/register.
        await UserChurchHelper.createForNewUser(user.id, user.email, isStaff ? au.churchId : undefined);
      }

      // Church staff only learn an existing user's name once that user is already linked to their church.
      if (isStaff && (isNewUser || isServerAdmin || (await this.userInChurch(user.id, au.churchId)))) return this.json({ ...this.publicUser(user), isNewUser }, 200);
      if (isStaff) return this.json({ id: user.id, email: user.email, isNewUser }, 200);
      return this.json({ id: user.id, isNewUser }, 200);
    });
  }

  private async userInChurch(userId: string, churchId: string): Promise<boolean> {
    if (!userId || !churchId) return false;
    if (await this.repos.userChurch.loadByUserId(userId, churchId)) return true;
    return this.repos.roleMember.existsForUser(churchId, userId);
  }

  /** Finds the account by the address as typed first, then by its canonical form (how sign-up stores it). */
  private async loadByTypedEmail(req: express.Request<unknown, unknown, unknown> & { typedEmail?: string }, canonical: string): Promise<User | null> {
    const typed: string = req.typedEmail || "";
    const user = typed ? await this.repos.user.loadByEmail(typed) : null;
    if (user || typed === canonical) return user;
    return this.repos.user.loadByEmail(canonical);
  }

  private publicUser(user: User) {
    return { id: user.id, email: user.email, firstName: user.firstName, lastName: user.lastName };
  }

  @httpPost("/register", ...registerValidation)
  public async register(req: express.Request<{}, {}, RegisterUserRequest>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

      if (!(await PublicPersonRateLimiter.allow(this.repos, LoginRateLimiter.getClientIp(req), "", "register", REGISTER_MAX_PER_IP, 60 * 60))) return this.json({ errors: ["Too many requests"] }, 429);

      const register: RegisterUserRequest = req.body;
      // Fake success so bots don't adapt; fillMs is optional so older clients (B1Mobile) still register. No honeypot: browser autofill filled it for real people.
      if (typeof register.fillMs === "number" && register.fillMs < REGISTER_MIN_FILL_MS) {
        console.log("Register: bot rejected", "fillMs=" + register.fillMs);
        return this.json({ email: register.email, firstName: register.firstName, lastName: register.lastName, mailConfigured: true }, 200);
      }
      let user: User = await this.repos.user.loadByEmail(register.email);
      let minted: { raw: string; stored: string } | null = null;
      let incompleteChurchLinking = false;

      if (user) return res.status(400).json({ errors: ["user already exists"] });
      else {
        const regStart = Date.now();
        const tempPassword = UniqueIdHelper.secret();
        user = { email: register.email, firstName: register.firstName, lastName: register.lastName };
        minted = Environment.isMailConfigured ? null : AuthGuidHelper.mint();
        if (minted) user.authGuid = minted.stored;
        user.registrationDate = new Date();
        user.password = bcrypt.hashSync(tempPassword, 10);
        console.log("Register: bcrypt", Date.now() - regStart, "ms");

        const mailConfigured = Environment.isMailConfigured;
        const code = mailConfigured ? generateVerificationCode() : null;
        const codeHash = code ? bcrypt.hashSync(code, 10) : null;

        if (mailConfigured) {
          try {
            const emailStart = Date.now();
            const emailPromises: Promise<unknown>[] = [];
            emailPromises.push(UserHelper.sendWelcomeEmail(register.email, code, register.appName, register.appUrl));

            if (Environment.emailOnRegistration) {
              const emailBody = "Name: " + UserHelper.escapeHtml(register.firstName) + " " + UserHelper.escapeHtml(register.lastName) + "<br/>Email: " + UserHelper.escapeHtml(register.email) + "<br/>App: " + UserHelper.escapeHtml(register.appName);
              emailPromises.push(TransactionalEmailHelper.sendTransactional(Environment.supportEmail, Environment.supportEmail, "B1", Environment.b1AdminRoot, "New User Registration", emailBody));
            }
            await Promise.all(emailPromises);
            console.log("Register: emails", Date.now() - emailStart, "ms");
          } catch (err) {
            this.logger.error(err);
            return this.json({ errors: ["Unable to send the verification email"] });
          }
        }

        let stepStart = Date.now();
        // A self-host owner grants server access explicitly. Never give it to
        // the first public registration, including two simultaneous signups.
        const userCount = localDirectory() ? undefined : await this.repos.user.loadCount();
        user = await this.repos.user.save(user);
        if (codeHash) await this.repos.user.updateVerification(user.id, codeHash, new Date(Date.now() + VERIFICATION_CODE_TTL_MS));
        console.log("Register: save user", Date.now() - stepStart, "ms");

        // Link only a unique matching person in the validated registration church.
        stepStart = Date.now();
        incompleteChurchLinking = await UserChurchHelper.createForNewUser(user.id, user.email, register.churchId) === false;
        console.log("Register: createForNewUser", Date.now() - stepStart, "ms");

        // Marketing: upsert Mautic contact for leader-facing apps (fire and forget)
        MauticHelper.registerUser(register.email, register.firstName, register.lastName, register.appName, register.churchId).catch(() => {});

        // Add first user to server admins group
        if (userCount === 0) {
          const roles = await this.repos.role.loadAll();
          const serverAdmins = roles.find((r) => r.churchId === "0" && r.name === "Server Admins");
          if (serverAdmins) await this.repos.roleMember.save({ roleId: serverAdmins.id, userId: user.id, addedBy: user.id });
        }
        console.log("Register: total", Date.now() - regStart, "ms");
      }
      user.password = null;
      user.authGuid = null;
      const mailConfigured = Environment.isMailConfigured;
      const response: User & { mailConfigured: boolean } = { ...user, mailConfigured };
      if (!mailConfigured && minted) response.authGuid = minted.raw;
      return this.json(incompleteChurchLinking ? { ...response, incompleteChurchLinking } : response, 200);
    });
  }

  @httpPost("/setPasswordGuid", body("newPassword").isString().isLength({ min: 6 }).withMessage("must be at least 6 chars long"))
  public async setPasswordGuid(req: express.Request<{}, {}, NewPasswordRequest>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
        if (hasNonStringField(req.body, ["authGuid"])) return this.json({ errors: ["Invalid request"] }, 400);
        const user = await this.repos.user.loadByAuthGuid(req.body.authGuid);
        if (user !== null && AuthGuidHelper.canSetPassword(user.authGuid)) {
          user.authGuid = "";
          const hashedPass = bcrypt.hashSync(req.body.newPassword, 10);
          user.password = hashedPass;
          await this.repos.user.save(user);
          const ip = AuditLogHelper.getClientIp(req);
          AuditLogHelper.log(this.repos, "", user.id, "security", "password_changed", "user", user.id, { email: user.email, method: "authGuid" }, ip);
          return { success: true, email: user.email };
        } else return { success: false };
      } catch (e) {
        if (Environment.currentEnvironment === "dev") {
          throw e;
        }
        this.logger.error(e);
        return this.error(["Unexpected error"]);
      }
    });
  }

  @httpPost("/forgot", body("userEmail").exists().customSanitizer(keepTypedEmail).trim().normalizeEmail({ gmail_remove_dots: false }).withMessage("enter a valid email address"))
  public async forgotPassword(req: express.Request<{}, {}, ResetPasswordRequest>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
          return res.status(400).json({ errors: errors.array() });
        }

        if (!Environment.isMailConfigured) {
          return res.status(400).json({ errors: ["Email is not configured on this server. Please contact your administrator to reset your password."], mailConfigured: false });
        }

        const rateLimitIp = LoginRateLimiter.getClientIp(req);
        // Own bucket so reset requests don't lock out password login; every request counts since each one reissues a code.
        const account = CODE_ISSUE_BUCKET + (req.body.userEmail || "").toString().trim().toLowerCase();
        if (!(await LoginRateLimiter.allow(this.repos, rateLimitIp, account, LoginRateLimiter.maxPerAccountStrict))) return this.json({ errors: ["Too many requests"] }, 429);
        await LoginRateLimiter.recordFailure(this.repos, rateLimitIp, account);

        const user = await this.loadByTypedEmail(req, req.body.userEmail);
        if (user !== null) {
          user.authGuid = "";
          const code = generateVerificationCode();
          const codeHash = bcrypt.hashSync(code, 10);
          const promises = [] as Promise<unknown>[];
          promises.push(this.repos.user.save(user));
          promises.push(this.repos.user.updateVerification(user.id, codeHash, new Date(Date.now() + VERIFICATION_CODE_TTL_MS)));
          promises.push(UserHelper.sendForgotEmail(user.email, code, req.body.appName, req.body.appUrl));
          await Promise.all(promises);
          const ip = AuditLogHelper.getClientIp(req);
          AuditLogHelper.log(this.repos, "", user.id, "security", "password_reset", "user", user.id, { email: user.email }, ip);
        }
        return this.json({ emailed: true }, 200);
      } catch (e) {
        if (Environment.currentEnvironment === "dev") {
          throw e;
        }
        this.logger.error(e);
        return this.error(["Unexpected error"]);
      }
    });
  }

  @httpPost("/verifyCode", body("email").isEmail().customSanitizer(keepTypedEmail).trim().normalizeEmail({ gmail_remove_dots: false }).withMessage("enter a valid email address"), body("code").isString().isLength({ min: 6, max: 6 }).withMessage("enter a 6-digit code"))
  public async verifyCode(req: express.Request<{}, {}, { email: string; code: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
          return res.status(400).json({ errors: errors.array() });
        }

        // Per-account bucket that survives code reissue, so /forgot can't reset the guess budget.
        const rateLimitIp = LoginRateLimiter.getClientIp(req);
        const account = CODE_VERIFY_BUCKET + (req.body.email || "").toString().trim().toLowerCase();
        if (!(await LoginRateLimiter.allow(this.repos, rateLimitIp, account, LoginRateLimiter.maxPerAccountStrict))) return this.json({ errors: ["Too many requests"] }, 429);

        const user = await this.loadByTypedEmail(req, req.body.email);
        if (user === null) return this.json({ errors: ["invalid code"] }, 400);
        if (!user.verificationCode || !user.verificationExpires || user.verificationCode.startsWith(LOGIN_CODE_PREFIX) || user.verificationCode.startsWith(EMAIL_CODE_PREFIX)) return this.json({ errors: ["invalid code"] }, 400);
        if (new Date(user.verificationExpires).getTime() < Date.now()) return this.json({ errors: ["code expired"] }, 400);

        const attempts = await this.repos.user.incrementVerificationAttempts(user.id);
        const ip = AuditLogHelper.getClientIp(req);
        if (attempts > VERIFICATION_MAX_ATTEMPTS) {
          await this.repos.user.clearVerification(user.id);
          AuditLogHelper.log(this.repos, "", user.id, "security", "verification_locked", "user", user.id, { email: user.email }, ip);
          return this.json({ errors: ["too many attempts"] }, 429);
        }

        const match = await bcrypt.compare(req.body.code, user.verificationCode);
        if (!match) {
          await LoginRateLimiter.recordFailure(this.repos, rateLimitIp, account);
          return this.json({ errors: ["invalid code"] }, 400);
        }

        const minted = AuthGuidHelper.mint();
        user.authGuid = minted.stored;
        await this.repos.user.save(user);
        await this.repos.user.clearVerification(user.id);
        AuditLogHelper.log(this.repos, "", user.id, "security", "code_verified", "user", user.id, { email: user.email }, ip);
        return this.json({ authGuid: minted.raw }, 200);
      } catch (e) {
        if (Environment.currentEnvironment === "dev") {
          throw e;
        }
        this.logger.error(e);
        return this.error(["Unexpected error"]);
      }
    });
  }

  @httpPost("/checkEmail", body("email").isEmail().customSanitizer(keepTypedEmail).trim().normalizeEmail({ gmail_remove_dots: false }))
  public async checkEmail(req: express.Request<{}, {}, { email: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

      if (!(await PublicPersonRateLimiter.allow(this.repos, LoginRateLimiter.getClientIp(req), "", "checkEmail", CHECK_EMAIL_MAX_PER_IP))) return this.json({ errors: ["Too many requests"] }, 429);

      const user = await this.loadByTypedEmail(req, req.body.email);
      return this.json({ exists: !!user, peopleMatches: [] }, 200);
    });
  }

  @httpPost("/setDisplayName", ...setDisplayNameValidation)
  public async setDisplayName(req: express.Request<{}, {}, { firstName: string; lastName: string; userId?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (isDelegated(this.httpContext)) return this.json(SESSION_REQUIRED, 403);
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }

      const workingUserId = req.body.userId || au.id;
      if (workingUserId !== au.id && !au.checkAccess(Permissions.server.admin)) return this.json({}, 401);
      let user = await this.repos.user.load(workingUserId);
      if (user !== null) {
        user.firstName = req.body.firstName;
        user.lastName = req.body.lastName;
        user = await this.repos.user.save(user);
      }
      if (!user) return this.json({}, 404);
      return this.json(this.publicUser(user), 200);
    });
  }

  // People are matched to church records by email, so a new address only counts once its owner proves it. Without a
  // code this emails one and answers { codeSent: true }; the same request with the code makes the change.
  @httpPost("/updateEmail", ...updateEmailValidation)
  public async updateEmail(req: express.Request<{}, {}, { email: string; userId?: string; code?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (isDelegated(this.httpContext)) return this.json(SESSION_REQUIRED, 403);
      const workingUserId = req.body.userId || au.id;
      if (workingUserId !== au.id && !au.checkAccess(Permissions.server.admin)) return this.json({}, 401);
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }

      const newEmail = req.body.email;
      let user = await this.repos.user.load(workingUserId);
      if (!user) return this.json({}, 404);
      const oldEmail = user.email;
      if ((oldEmail || "").toLowerCase() === newEmail.toLowerCase()) return this.json(this.publicUser(user), 200);
      const existingUser = await this.repos.user.loadByEmail(newEmail);
      if (existingUser !== null && existingUser.id !== workingUserId) return this.denyAccess(["Access denied"]);

      if (workingUserId === au.id && Environment.isMailConfigured) {
        const rateLimitIp = LoginRateLimiter.getClientIp(req);
        const account = EMAIL_CHANGE_BUCKET + au.id;
        if (!(await LoginRateLimiter.allow(this.repos, rateLimitIp, account, LoginRateLimiter.maxPerAccountStrict))) return this.json({ errors: ["Too many requests"] }, 429);
        // Counts every code sent and every guess.
        await LoginRateLimiter.recordFailure(this.repos, rateLimitIp, account);
        if (!req.body.code) {
          const code = generateVerificationCode();
          await this.repos.user.updateVerification(user.id, EMAIL_CODE_PREFIX + bcrypt.hashSync(this.emailCodeKey(code, newEmail), 10), new Date(Date.now() + VERIFICATION_CODE_TTL_MS));
          await UserHelper.sendEmailChangeCode(newEmail, code);
          return this.json({ ...this.publicUser(user), codeSent: true }, 200);
        }
        if (!(await this.consumeEmailCode(user, req.body.code, newEmail))) return this.json({ errors: ["Invalid or expired code"] }, 400);
        user = await this.repos.user.load(workingUserId);
      }

      user.email = newEmail;
      user = await this.repos.user.save(user);
      const ip = AuditLogHelper.getClientIp(req);
      await AuditLogHelper.log(this.repos, au.churchId, au.id, "security", "email_changed", "user", workingUserId, { oldEmail, newEmail }, ip);
      return this.json(this.publicUser(user), 200);
    });
  }

  private emailCodeKey(code: string, email: string) {
    return crypto.createHash("sha256").update(code + ":" + email.toLowerCase()).digest("base64");
  }

  private async consumeEmailCode(user: User, code: string, email: string): Promise<boolean> {
    const stored = user.verificationCode || "";
    if (!stored.startsWith(EMAIL_CODE_PREFIX) || !user.verificationExpires || new Date(user.verificationExpires).getTime() < Date.now()) return false;
    if ((await this.repos.user.incrementVerificationAttempts(user.id)) > VERIFICATION_MAX_ATTEMPTS) {
      await this.repos.user.clearVerification(user.id);
      return false;
    }
    if (!(await bcrypt.compare(this.emailCodeKey(code, email), stored.slice(EMAIL_CODE_PREFIX.length)))) return false;
    return this.repos.user.consumeVerification(user.id, stored);
  }

  @httpPost("/updateOptedOut")
  public async updateOptedOut(req: express.Request<{}, {}, { personId: string; optedOut: boolean }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.edit)) return this.json({}, 401);
      await this.repos.person.updateOptedOut(au.churchId, req.body.personId, req.body.optedOut);
      return this.json({}, 200);
    });
  }

  // authz-exempt: self-service — only ever loads/updates au.id (the JWT caller's own user); no request-supplied target id
  @httpPost("/updatePassword", body("newPassword").isLength({ min: 6 }).withMessage("must be at least 6 chars long"), body("currentPassword").isString().notEmpty().withMessage("current password is required"))
  public async updatePassword(req: express.Request<{}, {}, { newPassword: string; currentPassword: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (isDelegated(this.httpContext)) return this.json(SESSION_REQUIRED, 403);
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }

      let user = await this.repos.user.load(au.id);
      if (user !== null) {
        const stored = user.password?.toString() || "";
        if (!req.body.currentPassword || !stored || !bcrypt.compareSync(req.body.currentPassword, stored)) return this.denyAccess(["Incorrect password"]);
        const hashedPass = bcrypt.hashSync(req.body.newPassword, 10);
        user.password = hashedPass;
        user.authGuid = "";
        user = await this.repos.user.save(user);
        const ip = AuditLogHelper.getClientIp(req);
        await AuditLogHelper.log(this.repos, au.churchId, au.id, "security", "password_changed", "user", au.id, { email: user.email, method: "updatePassword" }, ip);
      }
      return this.json(this.publicUser(user), 200);
    });
  }

  @httpGet("/search")
  public async search(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.json({}, 401);

      const term = req.query.term ? req.query.term.toString() : "";
      if (!term || term.trim().length < 2) {
        return this.json([], 200);
      }

      const users = await this.repos.user.search(term.trim());
      users.forEach((user) => {
        user.password = null;
        user.authGuid = null;
        user.verificationCode = null;
      });

      return this.json(users, 200);
    });
  }

  @httpGet("/:id/details")
  public async details(req: express.Request<{ id: string }, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.json({}, 401);

      const user = await this.repos.user.load(req.params.id);
      if (!user) return this.json({}, 404);

      const churches: { id: string; name: string; subDomain: string; viaMembership: boolean; viaRoles: boolean }[] = [];
      const upsert = (church: { id?: string; name?: string; subDomain?: string }, key: "viaMembership" | "viaRoles") => {
        if (!church?.id) return;
        let entry = ArrayHelper.getOne(churches, "id", church.id);
        if (!entry) {
          entry = { id: church.id, name: church.name, subDomain: church.subDomain, viaMembership: false, viaRoles: false };
          churches.push(entry);
        }
        entry[key] = true;
      };

      (await this.repos.userChurch.loadForUser(user.id)).forEach((uc) => upsert(uc.church, "viaMembership"));
      (await this.repos.rolePermission.loadForUser(user.id, true)).forEach((uc) => upsert(uc.church, "viaRoles"));

      return this.json({
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        registrationDate: user.registrationDate,
        lastLogin: user.lastLogin,
        mfaEnabled: await this.repos.userMfa.isEnabled(user.id),
        churches
      }, 200);
    });
  }

  @httpGet("/:id/impersonate")
  public async impersonate(req: express.Request<{ id: string }, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (isDelegated(this.httpContext)) return this.json(SESSION_REQUIRED, 403);
      if (!au.checkAccess(Permissions.server.admin)) return this.json({}, 401);

      const targetUser = await this.repos.user.load(req.params.id);
      if (!targetUser) return this.json({}, 404);

      AuditLogHelper.log(this.repos, au.churchId, au.id, "security", "impersonate", "user", targetUser.id, { email: targetUser.email }, AuditLogHelper.getClientIp(req));
      return this.json({ jwt: AuthenticatedUser.getUserJwt(targetUser, "2 hours") }, 200);
    });
  }

  @httpPost("/sendInviteEmail")
  public async sendInviteEmail(req: express.Request<{}, {}, { email: string; personName: string; contextName: string; churchName: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.edit)) return this.json({}, 401);
      const { email, personName, contextName } = req.body;
      if (!email || !contextName) return res.status(400).json({ errors: ["email and contextName are required"] });
      // SES rejects these with a 500-shaped exception; the fix is the person's stored address.
      if (/[\s\p{Cc}]/u.test(email)) return res.status(400).json({ errors: ["That email address has a space or hidden character in it. Correct it on the person's record."] });

      // Only invite people already in this church; otherwise this is an open relay from our SES identity.
      const matches = await this.repos.person.searchEmail(au.churchId, email);
      if (!matches.some((p: Person) => (p.email || "").toLowerCase() === email.toLowerCase())) return res.status(400).json({ errors: ["No person in this church has that email"] });
      // Fixed template (church name and role only). Not church-written mail, so it skips ChurchEmailLimiter and has its own caps.
      const day = 24 * 60 * 60;
      if (!(await PublicPersonRateLimiter.allow(this.repos, "to:" + email.toLowerCase(), au.churchId, "inviteTo", INVITES_PER_ADDRESS, day))
        || !(await PublicPersonRateLimiter.allow(this.repos, "church", au.churchId, "invite", INVITES_PER_CHURCH, day))) return this.json({ errors: ["Too many invites have been sent today. Please try again tomorrow."] }, 429);
      const church = await this.repos.church.loadById(au.churchId);

      const inviterEmail = au.email || undefined;
      let loginLink = "/login?action=register";
      let actionLabel = "Sign Up";
      const user = await this.repos.user.loadByEmail(email);
      if (user) {
        loginLink = "/login";
        actionLabel = "Log In";
        // loadOrCreate gives new users a random password and lastLogin = registrationDate; they need to set their own.
        const neverLoggedIn = user.lastLogin && user.registrationDate && new Date(user.lastLogin).getTime() === new Date(user.registrationDate).getTime();
        if (neverLoggedIn) {
          const minted = AuthGuidHelper.mintInvite();
          user.authGuid = minted.stored;
          await this.repos.user.save(user);
          loginLink = "/login?auth=" + minted.raw;
          actionLabel = "Set Your Password";
        }
      }
      await UserHelper.sendInviteEmail(email, (personName || "").slice(0, 100), contextName.slice(0, 100), church?.name || "", loginLink, actionLabel, inviterEmail);
      return this.json({ success: true }, 200);
    });
  }

  // authz-exempt: self-service — deletes only au.id (caller's own user, userChurch, roleMembers); no request-supplied target id
  @httpDelete("/")
  public async Delete(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (isDelegated(this.httpContext)) return this.json(SESSION_REQUIRED, 403);
      const soleAdminChurchIds = await this.repos.roleMember.loadSoleDomainAdminChurchIds(au.id);
      if (soleAdminChurchIds.length > 0) {
        const churches = await this.repos.church.loadByIds(soleAdminChurchIds);
        const names = churches.map((c) => c.name).join(", ") || "your church";
        return this.json({ errors: ["You are the only Domain Admin for " + names + ". Make someone else a Domain Admin before deleting your account."] }, 400);
      }
      const store = demoStore();
      if (store) await this.repos.roleMember.deleteUser(au.id);
      await this.repos.user.delete(au.id);
      await this.repos.userChurch.delete(au.id);
      if (!store) await this.repos.roleMember.deleteUser(au.id);
      return this.json({});
    });
  }
}
