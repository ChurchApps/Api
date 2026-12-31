import { controller, httpPost, httpGet, requestParam, httpDelete } from "inversify-express-utils";
import express from "express";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { Person, Household, SearchCondition, Group, FormSubmission, Form } from "../models/index.js";
import { Repos } from "../repositories/index.js";
import { personIdSet } from "../helpers/personIds.js";
import { BulkPersonDeleteRequest, BulkPersonUpdateRequest, PersonMergeBody } from "../models/requests.js";
import { ArrayHelper, type AuthenticatedUser } from "@churchapps/apihelper";
import { Environment, Permissions, PersonConditionHelper, PersonHelper, PublicChurchContext, PublicEmailThrottle, PublicPersonRateLimiter, LoginRateLimiter, UserChurchHelper, ListRuleHelper } from "../helpers/index.js";
import { WebhookDispatcher } from "../../../shared/webhooks/index.js";
import { TransactionalEmailHelper } from "../../../shared/helpers/TransactionalEmailHelper.js";
import { ContactVisibilityHelper } from "../helpers/ContactVisibilityHelper.js";
import { HouseholdOrderHelper } from "../helpers/HouseholdOrderHelper.js";
import { MembershipStatusHelper, type MembershipStatusConfig } from "../helpers/MembershipStatusHelper.js";
import { GuestRegistrationHelper, type GuestAddress, type GuestFieldModes, type GuestMember } from "../helpers/GuestRegistrationHelper.js";
import { CustomFieldPermissionHelper } from "../helpers/CustomFieldPermissionHelper.js";
import { MessagingSafetyHelper, type MessagingSafetyPerson } from "../../../shared/helpers/MessagingSafetyHelper.js";
import { HouseholdRole } from "../../../shared/helpers/HouseholdRole.js";
import { PhotoDataUrl } from "../../../shared/helpers/PhotoDataUrl.js";

// Body of the anonymous contact-a-group-leader email.
interface PublicEmailRequest { churchId?: string; personId?: string; groupId?: string; subject?: string; body?: string; appName?: string }

// Term/email search input, from the query string (GET) or the body (POST).
type SearchParams = express.Request["query"] | { email?: string; term?: string };

@controller("/membership/people")
export class PersonController extends MembershipBaseController {
  @httpGet("/guest-register/options")
  public async guestRegisterOptions(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      // authz-exempt: anon read of the church's public sign-up checklist, behind the same binding and opt-in as the POST.
      const claimedChurchId = req.query?.churchId?.toString();
      const bind = PublicChurchContext.bind(req, claimedChurchId);
      if (bind.mismatch) return this.json({ error: "churchId does not match site context" }, 401);
      const churchId = bind.churchId || claimedChurchId;
      if (!churchId) return this.json({ error: "churchId is required" }, 400);
      const settings = await this.loadGuestRegistrationSettings(churchId);
      if (!bind.churchId && !settings.enabled) return this.json({ error: "Guest registration is not enabled" }, 401);
      if (!(await PublicPersonRateLimiter.allow(this.repos, LoginRateLimiter.getClientIp(req), churchId, "guest-register-options", 120))) return this.json({ error: "Too many requests" }, 429);
      return settings.modes;
    });
  }

  @httpPost("/guest-register")
  public async guestRegister(req: express.Request<{}, {}, { churchId: string, members: GuestMember[], address?: GuestAddress, maritalStatus?: string, comments?: string, siteToken?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      // authz-exempt: anon endpoint; a claimed churchId is only honored once it matches the signed site/church token, or the church itself opted in via enableQRGuestRegistration.
      const claimedChurchId = req.body?.churchId;
      const bind = PublicChurchContext.bind(req, claimedChurchId);
      if (bind.mismatch) return this.json({ error: "churchId does not match site context" }, 401);
      const churchId = bind.churchId || claimedChurchId;
      if (!churchId) return this.json({ error: "churchId is required" }, 400);
      const settings = await this.loadGuestRegistrationSettings(churchId);
      if (!bind.churchId && !settings.enabled) return this.json({ error: "Guest registration is not enabled" }, 401);
      const members = req.body?.members;
      if (!members || !Array.isArray(members) || members.length === 0) return this.json({ error: "At least one member is required" }, 400);
      if (members.length > 10) return this.json({ error: "Maximum 10 members per registration" }, 400);
      // Fields the church turned off are dropped, even when the client sends them.
      const { error, registration } = GuestRegistrationHelper.sanitize(req.body, settings.modes);
      if (error) return this.json({ error }, 400);
      if (!(await PublicPersonRateLimiter.allow(this.repos, LoginRateLimiter.getClientIp(req), churchId, "guest-register"))) return this.json({ error: "Too many requests" }, 429);
      const { groupId, recordAttendance } = await this.loadGuestRegistrationGroup(churchId);
      await PersonHelper.registerGuestHousehold(churchId, registration, groupId, recordAttendance);
      // Never return matched or created person/household IDs to an anonymous open-QR caller.
      return { ok: true };
    });
  }

  @httpPost("/public/email")
  public async publicEmail(req: express.Request<{}, {}, PublicEmailRequest>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      // authz-exempt: anon group-leader contact; churchId is the public target church
      const churchId = req.body.churchId;
      const personId = req.body.personId;
      const groupId = req.body.groupId;
      if (!churchId || !personId) return this.json({ error: "churchId and personId are required" }, 400);
      const ipAddress = LoginRateLimiter.getClientIp(req);
      if (!(await PublicPersonRateLimiter.allow(this.repos, ipAddress, churchId, "public-email"))) return this.json({ error: "Too many requests" }, 429);
      // The target must lead a publicly visible group - the same people the anonymous
      // /groupmembers/public/leaders roster exposes. When the caller names the group it is
      // contacting, the leadership has to be in that group, not just anywhere in the church.
      if (!(await this.repos.groupMember.isPublicGroupLeader(churchId, personId, groupId))) return this.denyAccess(["Unable to send"]);
      // Durable per-target cap; the per-IP guard above can't stop an attacker rotating IPs.
      if (!(await PublicEmailThrottle.allow(this.repos, churchId, personId))) return this.json({ error: "Too many requests" }, 429);

      // Escape attacker-supplied subject/body before they're injected raw into the HTML email template (anon endpoint).
      // The body is allowed to keep simple <br> line breaks (the legit contact-group-leader form sends those); everything else is neutralized.
      const subject = this.escapeHtml(req.body.subject);
      const body = this.escapeHtml(req.body.body).replace(/&lt;br\s*\/?&gt;/gi, "<br />");
      const appName = req.body.appName;

      const person: Person = await this.repos.person.load(churchId, personId);
      if (!person?.email) return this.denyAccess(["Unable to send"]);

      // Recorded before the send so a slow send cannot let concurrent requests past the cap.
      await PublicEmailThrottle.record(this.repos, churchId, personId, ipAddress);
      await TransactionalEmailHelper.sendTransactional(Environment.supportEmail, person.email, appName, null, subject, body);
      return { success: true };
    });
  }

  private escapeHtml(value: unknown): string {
    if (value === null || value === undefined) return "";
    return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  @httpGet("/timeline")
  public async timeline(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.id || !au.churchId || au.churchId === "0") return this.json({}, 401);
      const result: { people: Person[]; groups: Group[] } = { people: [], groups: [] };
      const peopleIds: string[] = req.query.personIds ? req.query.personIds.toString().split(",") : [];
      const groupIds: string[] = req.query.groupIds ? req.query.groupIds.toString().split(",") : [];
      if (peopleIds.length > 0) {
        const tmpPeople = await this.repos.person.loadByIds(au.churchId, peopleIds);
        // Any signed-in person can call this, so without People View it gives names and photos only.
        result.people = au.checkAccess(Permissions.people.view)
          ? this.repos.person.convertAllToModelWithPermissions(au.churchId, tmpPeople, au.checkAccess(Permissions.people.edit))
          : this.repos.person.convertAllToBasicModel(au.churchId, tmpPeople.filter((p) => !p.optedOut || p.id === au.personId));
      }
      if (groupIds.length > 0) {
        const groups = (await this.repos.group.loadByIds(au.churchId, groupIds)) as Group[];
        result.groups = au.checkAccess(Permissions.groupMembers.view) ? groups : groups.filter((g) => !g.confidential || au.groupIds?.includes(g.id));
      }
      return result;
    });
  }

  @httpGet("/claim/:churchId")
  public async claim(@requestParam("churchId") churchId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      return PersonHelper.claim(au, churchId);
    });
  }

  @httpGet("/recent")
  public async getRecent(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      // View Names wins over directory access so a member taking attendance can pick visitors.
      if (!au.checkAccess(Permissions.people.view) && au.checkAccess(Permissions.people.viewNames)) {
        const data = await this.repos.person.loadRecent(au.churchId, true);
        return this.repos.person.convertAllToBasicModel(au.churchId, data);
      }
      if (!au.checkAccess(Permissions.people.view) && !(await this.canViewDirectory(au))) return this.json({}, 401);
      else {
        const filterOptedOut = !au.checkAccess(Permissions.people.view);
        const data = await this.repos.person.loadRecent(au.churchId, filterOptedOut);
        const result = this.repos.person.convertAllToModelWithPermissions(au.churchId, data, au.checkAccess(Permissions.people.edit));
        return await this.filterPeople(result, au);
      }
    });
  }

  @httpGet("/list")
  public async getList(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.view) && !(await this.canViewDirectory(au))) return this.json({}, 401);
      else {
        const pageSize = req.query.pageSize ? Math.max(parseInt(req.query.pageSize as string, 10) || 0, 0) : 0;
        const filterOptedOut = !au.checkAccess(Permissions.people.view);
        const activeOnly = req.query.activeOnly === "1" || req.query.activeOnly === "true";
        const data = await this.repos.person.loadAlphabetical(au.churchId, pageSize, filterOptedOut, activeOnly);
        const result = this.repos.person.convertAllToModelWithPermissions(au.churchId, data, au.checkAccess(Permissions.people.edit));
        return await this.filterPeople(result, au);
      }
    });
  }

  @httpGet("/demographics")
  public async getDemographics(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.view)) return this.json({}, 401);
      else return await this.repos.person.loadDemographics(au.churchId);
    });
  }

  @httpGet("/household/:householdId")
  public async getHouseholdMembers(@requestParam("householdId") householdId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const canView = au.checkAccess(Permissions.people.view) || au.checkAccess(Permissions.people.edit);
      if (!canView && this.isCheckinOnly(au)) return this.repos.person.convertAllToCheckinModel(au.churchId, await this.repos.person.loadByHousehold(au.churchId, householdId));
      if (!canView) {
        const self = au.personId ? await this.repos.person.load(au.churchId, au.personId) : null;
        if (!self || self.householdId !== householdId) return this.json({}, 401);
      }
      const result = this.repos.person.convertAllToModelWithPermissions(au.churchId, await this.repos.person.loadByHousehold(au.churchId, householdId), au.checkAccess(Permissions.people.edit));
      return await this.appendAllowDirectMessages(result, result, au);
    });
  }

  @httpPost("/loadOrCreate")
  public async loadOrCreate(req: express.Request<{}, {}, { email?: string; firstName?: string; lastName?: string; churchId?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const { email, firstName, lastName } = req.body || {};
      // authz-exempt: anon endpoint; a claimed churchId is checked against the signed site/church token when present, and otherwise against a live, non-archived church plus a rate limit.
      const claimedChurchId = req.body?.churchId;
      const bind = PublicChurchContext.bind(req, claimedChurchId);
      if (bind.mismatch) return this.json({ error: "churchId does not match site context" }, 401);
      const churchId = bind.churchId || claimedChurchId;
      if (!churchId) return this.json({ error: "churchId is required" }, 400);
      if (!email || !firstName || !lastName) return this.json({ error: "email, firstName, and lastName are required" }, 400);
      if (!bind.churchId) {
        const church = await this.repos.church.loadById(churchId);
        if (!church || church.archivedDate) return this.json({ error: "Invalid church" }, 401);
        if (!(await PublicPersonRateLimiter.allow(this.repos, LoginRateLimiter.getClientIp(req), churchId, "loadOrCreate"))) return this.json({ error: "Too many requests" }, 429);
      }
      // allowRestore false: an anon caller must never resurrect a deleted person. The name echoed back is
      // the one submitted, so an email lookup can't reveal an existing member's stored name or contact info.
      const person: Person = await PersonHelper.getPerson(churchId, email, firstName, lastName, false, false);
      return { id: person.id, name: { first: firstName, last: lastName, display: (firstName + " " + lastName).trim() } };
    });
  }

  @httpPost("/household/:householdId")
  public async saveMembers(@requestParam("householdId") householdId: string, req: express.Request<{}, {}, Person[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.edit)) return this.json({}, 401);
      else {
        // save submitted
        const promises: Promise<Person>[] = [];
        req.body.forEach((person) => {
          person.churchId = au.churchId;
          promises.push(this.repos.person.updateHousehold(person));
        });
        const result = await Promise.all(promises);

        // remove missing
        const removePromises: Promise<void>[] = [];
        const dbPeople = await this.repos.person.loadByHousehold(au.churchId, householdId);
        dbPeople.forEach((dbPerson: Person) => {
          let match = false;
          req.body.forEach((person) => {
            if (person.id === dbPerson.id) match = true;
          });
          if (!match) {
            const p = this.repos.person.convertToModelWithPermissions(au.churchId, dbPerson, au.checkAccess(Permissions.people.edit));
            p.churchId = au.churchId;
            removePromises.push(this.removeFromHousehold(p));
          }
        });
        if (removePromises.length > 0) await Promise.all(removePromises);
        await this.repos.household.deleteUnused(au.churchId);
        return this.repos.person.convertAllToModelWithPermissions(au.churchId, result, au.checkAccess(Permissions.people.edit));
      }
    });
  }

  private async removeFromHousehold(person: Person) {
    const household: Household = { churchId: person.churchId, name: person.name.last };
    return this.repos.household.save(household).then(async (h) => {
      person.householdId = h.id;
      person.householdRole = "Head";
      await this.repos.person.updateHousehold(person);
    });
  }

  @httpGet("/attendance")
  public async loadAttendees(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.edit)) return this.json({}, 401);
      else {
        const campusId = req.query.campusId === undefined ? "" : req.query.campusId.toString();
        const serviceId = req.query.serviceId === undefined ? "" : req.query.serviceId.toString();
        const serviceTimeId = req.query.serviceTimeId === undefined ? "" : req.query.serviceTimeId.toString();
        const groupId = req.query.groupId === undefined ? "" : req.query.groupId.toString();
        const categoryName = req.query.categoryName === undefined ? "" : req.query.categoryName.toString();
        const startDate = req.query.startDate === undefined ? null : new Date(req.query.startDate.toString());
        const endDate = req.query.endDate === undefined ? null : new Date(req.query.endDate.toString());
        const data = await this.repos.person.loadAttendees(au.churchId, campusId, serviceId, serviceTimeId, categoryName, groupId, startDate, endDate);
        return this.repos.person.convertAllToModelWithPermissions(au.churchId, data, au.checkAccess(Permissions.people.edit));
      }
    });
  }

  @httpGet("/search/phone")
  public async searchPhone(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (this.isCheckinOnly(au)) {
        const rows = await this.repos.person.searchPhone(au.churchId, req.query.number?.toString() ?? "");
        return this.repos.person.convertAllToCheckinModel(au.churchId, rows.filter((p) => !p.optedOut));
      }
      if (!au.checkAccess(Permissions.people.view) && !(await this.canViewDirectory(au))) return this.json({}, 401);
      else {
        const phoneNumber = req.query.number?.toString() ?? "";
        const data = await this.repos.person.searchPhone(au.churchId, phoneNumber);
        const result = this.repos.person.convertAllToModelWithPermissions(au.churchId, data, au.checkAccess(Permissions.people.edit));
        const people = await this.filterPeople(result, au);
        if (au.checkAccess(Permissions.people.view)) return people;
        // A match on a number the person hides would confirm it.
        const digits = (value: string) => (value || "").replace(/\D/g, "");
        const visibleNumbers = (p: Person) => [p.contactInfo?.mobilePhone, p.contactInfo?.homePhone, p.contactInfo?.workPhone].map(digits);
        return people.filter((p) => visibleNumbers(p).some((n) => n && n.includes(digits(phoneNumber))));
      }
    });
  }

  @httpGet("/search/group")
  public async searchGroup(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.view) && !(await this.canViewDirectory(au))) return this.json({}, 401);
      else {
        let data: Record<string, unknown>[] = [];
        const groupId = req.query.groupId?.toString() ?? "";
        const members = await this.repos.groupMember.loadForGroup(au.churchId, groupId);
        // Same rule as GET /groupmembers: a roster is for staff and the group's own members.
        if (!au.checkAccess(Permissions.groupMembers.view) && !members.some((m) => m.personId === au.personId)) return this.json({}, 401);
        if (members.length === 0) {
          return data;
        }
        const peopleIds = ArrayHelper.getIds(members, "personId");
        data = await this.repos.person.loadByIds(au.churchId, peopleIds);
        const result = this.repos.person.convertAllToModelWithPermissions(au.churchId, data, au.checkAccess(Permissions.people.edit));
        return await this.filterPeople(result, au);
      }
    });
  }

  @httpGet("/search")
  public async search(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (this.isCheckinOnly(au)) return await this.searchCheckin(au, req.query);
      if (!au.checkAccess(Permissions.people.view) && au.checkAccess(Permissions.people.viewNames)) return await this.searchNamesOnly(au, req.query);
      if (!au.checkAccess(Permissions.people.view) && !(await this.canViewDirectory(au))) return this.json({}, 401);
      else {
        let data = null;
        const email: string = req.query.email?.toString();
        if (email) data = await this.repos.person.searchEmail(au.churchId, email);
        else {
          const term = req.query.term?.toString() ?? "";
          const filterOptedOut = !au.checkAccess(Permissions.people.view);
          data = await this.repos.person.search(au.churchId, term, filterOptedOut);
        }
        const result = this.repos.person.convertAllToModelWithPermissions(au.churchId, data, au.checkAccess(Permissions.people.edit));
        await this.appendAllowDirectMessages(result, result, au);
        return this.visibleEmailMatches(await this.filterPeople(result, au), email, au);
      }
    });
  }

  // Checkin without View People: term search for the kiosk, adding what it needs to open the household and print labels
  private async searchCheckin(au: AuthenticatedUser, params: SearchParams) {
    if (params?.email) return [];
    const data = await this.repos.person.search(au.churchId, params?.term?.toString() ?? "", true);
    return this.repos.person.convertAllToCheckinModel(au.churchId, data);
  }

  // "View People Names Only": term search for pickers, returning only id, name, photo and status
  private async searchNamesOnly(au: AuthenticatedUser, params: SearchParams) {
    if (params?.email) return [];
    const term = params?.term?.toString() ?? "";
    const data = await this.repos.person.search(au.churchId, term, true);
    return this.repos.person.convertAllToBasicModel(au.churchId, data);
  }

  @httpGet("/basic")
  public async getBasic(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.id || !au.churchId || au.churchId === "0") return this.json({}, 401);
      const idList = (req.query.ids?.toString() ?? "").split(",").filter(Boolean);
      const ids: string[] = [];
      idList.forEach((id) => ids.push(id));
      const data = await this.repos.person.loadByIds(au.churchId, ids);
      const result = this.repos.person.convertAllToBasicModel(au.churchId, data);
      await this.appendAllowDirectMessages(result, data, au);
      return await this.filterPeople(result, au);
    });
  }

  // Names and photos for ids the caller already holds. Any permission on this church is enough,
  // so a donation or attendance role can label people without View People. No directory filter.
  @httpGet("/names")
  public async getNames(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.canLookupNames(au)) return this.json({}, 401);
      const ids = (req.query.ids?.toString() ?? "").split(",");
      return this.lookupNames(au, ids);
    });
  }

  @httpPost("/names")
  public async postNames(req: express.Request<{}, {}, { ids?: string[]; peopleIds?: string[] }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.canLookupNames(au)) return this.json({}, 401);
      const raw = req.body?.peopleIds ?? req.body?.ids ?? [];
      return this.lookupNames(au, Array.isArray(raw) ? raw : []);
    });
  }

  @httpGet("/directory/:id")
  public async getDirectoryPeople(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (au.personId !== id && !au.checkAccess(Permissions.people.view)) {
        if (!(await this.canViewDirectory(au))) return this.json({}, 401);
        if (id === "all") {
          const directoryVisibility = await this.getDirectoryVisibilitySetting(au.churchId);
          const data = await this.repos.person.loadMembersByVisibility(au.churchId, directoryVisibility, await MembershipStatusHelper.load(au.churchId, this.repos));
          return this.repos.person.convertAllToBasicModel(au.churchId, data);
        } else {
          const data = await this.repos.person.load(au.churchId, id);
          if (!data) return null;
          const result = this.repos.person.convertToModelWithPermissions(au.churchId, data, false);
          return this.repos.person.convertToPreferenceModel(au.churchId, await ContactVisibilityHelper.redact(au, result, this.repos));
        }
      } else {
        if (id === "all") {
          return this.repos.person.convertAllToModelWithPermissions(au.churchId, await this.repos.person.loadAll(au.churchId), false);
        } else {
          const data = await this.repos.person.load(au.churchId, id);
          if (!data) return null;
          const result = this.repos.person.convertToModelWithPermissions(au.churchId, data, au.checkAccess(Permissions.people.edit));
          await this.appendFormSubmissions(au.churchId, result, this.repos);
          return result;
        }
      }
    });
  }

  @httpGet("/ids")
  public async getMultiple(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const canView = au.checkAccess(Permissions.people.view);
      const canNames = au.checkAccess(Permissions.people.viewNames);
      // View Names wins over directory access: attendance needs visitors, and this
      // permission promises id, name and photo rather than a profile.
      if (!canView && !canNames && !this.isCheckinOnly(au) && !(await this.canViewDirectory(au))) return this.json({}, 401);
      const idList = (req.query.ids?.toString() ?? "").split(",").filter(Boolean);
      const data = await this.repos.person.loadByIds(au.churchId, idList);
      // Checkout loads checked-in people by id to find the household; directory opt-outs
      // can be checked in (household load returns them), so they must come back here too.
      if (this.isCheckinOnly(au)) return this.repos.person.convertAllToCheckinModel(au.churchId, data);
      if (!canView && canNames) {
        const visible = data.filter((p) => !p.optedOut || p.id === au.personId);
        return this.repos.person.convertAllToBasicModel(au.churchId, visible);
      }
      const result = this.repos.person.convertAllToModelWithPermissions(au.churchId, data, au.checkAccess(Permissions.people.edit));
      return await this.filterPeople(result, au);
    });
  }

  @httpGet("/possibleDuplicates")
  public async getPossibleDuplicates(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.edit)) return this.json({}, 401);
      const pairs = await this.repos.person.findPossibleDuplicatePairs(au.churchId);
      const ids = Array.from(new Set(pairs.flatMap((p) => [p.personId1, p.personId2])));
      const people = this.repos.person.convertAllToModelWithPermissions(au.churchId, await this.repos.person.loadByIds(au.churchId, ids), true);
      const byId = new Map(people.map((p) => [p.id, p]));
      return pairs
        .filter((p) => byId.has(p.personId1) && byId.has(p.personId2))
        .map((p) => ({ person1: byId.get(p.personId1), person2: byId.get(p.personId2), matchedOn: p.matchedOn }))
        .sort((a, b) => (a.person1!.name?.last || "").localeCompare(b.person1!.name?.last || "") || (a.person1!.name?.first || "").localeCompare(b.person1!.name?.first || ""));
    });
  }

  // The family listed on a directory profile. Only people the directory itself lists: opted-out people and statuses
  // the church keeps out of it are left off, and someone who isn't listed has no family here either.
  @httpGet("/:id/household")
  public async getDirectoryHousehold(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.view) && !(await this.canViewDirectory(au))) return this.json({}, 401);
      const person = await this.repos.person.load(au.churchId, id);
      if (!person?.householdId) return [];
      const rows = await this.repos.person.loadByHousehold(au.churchId, person.householdId);
      const listed = await this.filterPeople(this.repos.person.convertAllToModelWithPermissions(au.churchId, rows, false), au);
      if (!listed.some((p) => p.id === id)) return [];
      return listed.map((p) => ({ id: p.id, name: { display: p.name?.display }, photo: p.photo, photoUpdated: p.photoUpdated, membershipStatus: p.membershipStatus, householdRole: p.householdRole }));
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const isSelf = au.personId === id;
      const canView = au.checkAccess(Permissions.people.view);
      if (!isSelf && !canView && !(await this.canViewDirectory(au))) return this.json({}, 401);
      const data = await this.repos.person.load(au.churchId, id);
      if (!data) return null;
      if (!isSelf && !canView) {
        const limited = this.repos.person.convertToModelWithPermissions(au.churchId, data, false);
        const profile = this.repos.person.convertToPreferenceModel(au.churchId, await ContactVisibilityHelper.redact(au, limited, this.repos));
        // The profile's Message button reads this; without it the button opens a conversation that can't be used.
        await this.appendAllowDirectMessages([profile], [limited], au);
        return profile;
      }
      const result = this.repos.person.convertToModelWithPermissions(au.churchId, data, au.checkAccess(Permissions.people.edit));
      await this.appendFormSubmissions(au.churchId, result, this.repos);
      await this.appendAllowDirectMessages([result], [result], au);
      return result;
    });
  }

  @httpGet("/")
  public async getAll(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.view) && !(await this.canViewDirectory(au))) return this.json({}, 401);
      else {
        let data: Record<string, unknown>[];
        if (au.checkAccess(Permissions.people.view)) {
          data = await this.repos.person.loadAll(au.churchId);
        } else {
          const directoryVisibility = await this.getDirectoryVisibilitySetting(au.churchId);
          data = await this.repos.person.loadMembersByVisibility(au.churchId, directoryVisibility, await MembershipStatusHelper.load(au.churchId, this.repos));
        }
        const result = this.repos.person.convertAllToModelWithPermissions(au.churchId, data, au.checkAccess(Permissions.people.edit));
        await this.appendAllowDirectMessages(result, result, au);
        return HouseholdOrderHelper.stamp(await this.filterPeople(result, au), result);
      }
    });
  }

  @httpPost("/search")
  public async searchPost(req: express.Request<{}, {}, { email?: string; term?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.view) && au.checkAccess(Permissions.people.viewNames)) return await this.searchNamesOnly(au, req.body);
      if (!au.checkAccess(Permissions.people.view) && !(await this.canViewDirectory(au))) return this.json({}, 401);
      else {
        let data = null;
        const email: string = req.body.email?.toString();
        if (email) data = await this.repos.person.searchEmail(au.churchId, email);
        else {
          const term = req.body.term?.toString() ?? "";
          data = await this.repos.person.search(au.churchId, term);
        }
        const result = this.repos.person.convertAllToModelWithPermissions(au.churchId, data, au.checkAccess(Permissions.people.edit));
        return this.visibleEmailMatches(await this.filterPeople(result, au), email, au);
      }
    });
  }

  @httpPost("/duplicates")
  public async duplicates(req: express.Request<{}, {}, { email?: string; phone?: string; firstName?: string; lastName?: string; birthDate?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      // Matching on contact details or birthdays reveals them, so directory access is not enough.
      if (!au.checkAccess(Permissions.people.view) && !au.checkAccess(Permissions.people.edit)) return this.json({}, 401);
      else {
        const { email, phone, firstName, lastName, birthDate } = req.body || {};
        const data = await this.repos.person.findPossibleDuplicates(au.churchId, { email, phone, firstName, lastName, birthDate: birthDate ? new Date(birthDate) : undefined });
        const result = this.repos.person.convertAllToModelWithPermissions(au.churchId, data, au.checkAccess(Permissions.people.edit));
        return await this.filterPeople(result, au);
      }
    });
  }

  @httpPost("/advancedSearch")
  public async advancedSearch(req: express.Request<{}, {}, SearchCondition[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      // Conditions can test any field of the record, so directory access is not enough.
      if (!au.checkAccess(Permissions.people.view) && !au.checkAccess(Permissions.people.edit)) return this.json({}, 401);
      const conditions = req.body ?? [];
      if (!Array.isArray(conditions)) return this.json({ error: "Expected an array of search conditions" }, 400);
      else {
        let data: Record<string, unknown>[] = await this.repos.person.loadAll(au.churchId);
        const fieldConditions = conditions.filter((c) => typeof c.field === "string" && c.field.startsWith("personField_"));
        const standardConditions = conditions.filter((c) => !(typeof c.field === "string" && c.field.startsWith("personField_")));
        if (fieldConditions.length) {
          // Matching on a custom field reveals its values: full People View plus the field's own view permission.
          if (!au.checkAccess(Permissions.people.view)) return this.json({}, 403);
          const fieldIds = [...new Set(fieldConditions.map((c) => c.field.substring("personField_".length)))];
          if ((await ListRuleHelper.hiddenFields(au.churchId, fieldIds, au, this.repos)).length) return this.json({}, 403);
        }
        if (fieldConditions.length) data = await ListRuleHelper.filterByFieldConditions(au.churchId, data, fieldConditions, this.repos);
        if (standardConditions.some((c) => c.field === "hasLogin")) {
          // Who has a login is a People View detail, the same as on the profile.
          if (!au.checkAccess(Permissions.people.view)) return this.json({}, 403);
          await ListRuleHelper.addHasLogin(au.churchId, data, this.repos);
        }
        const timeZone = PersonConditionHelper.usesThisMonth(standardConditions) ? (await this.repos.church.loadById(au.churchId))?.timeZone : undefined;
        data = PersonConditionHelper.apply(data, standardConditions, timeZone);
        const result = this.repos.person.convertAllToModelWithPermissions(au.churchId, data, au.checkAccess(Permissions.people.edit));
        return await this.filterPeople(result, au);
      }
    });
  }

  // Device credentials can add a guest, never edit an existing person or assign roles.
  @httpPost("/stationGuest")
  public async stationGuest(req: express.Request, res: express.Response) {
    return this.actionWrapper(req, res, async au => {
      if (!au.checkAccess(Permissions.attendance.checkin) || au.apiName !== "B1Station" || !au.id) return this.json({}, 403);
      const { first, last, email, householdId } = req.body || {};
      if (![first, last, householdId].every(v => typeof v === "string" && v.trim() && v.length <= 100)
        || typeof email !== "string" || email.length > 254 || !await this.repos.household.load(au.churchId, householdId)) return this.json({}, 400);
      const guest = await this.repos.person.save({ churchId: au.churchId, householdId, name: { first, last, display: first + " " + last }, contactInfo: { email } });
      await WebhookDispatcher.emit(au.churchId, "person.created", guest);
      return { id: guest.id };
    });
  }

  // A member's Add Family Member, for churches with no Directory Approval Group (where edits apply without review).
  // The new person always lands in the caller's own household; churches that review changes get a task instead.
  @httpPost("/familyMember")
  public async addFamilyMember(req: express.Request<{}, {}, { first?: string, last?: string, prefix?: string, mobilePhone?: string, email?: string, photo?: string, householdRole?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.editSelf) || !au.personId) return this.json({}, 401);
      const clean = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");
      const first = clean(req.body?.first, 50);
      if (!first) return this.json({ error: "first is required" }, 400);
      const settings = this.repos.setting.convertAllToModel(au.churchId, await this.repos.setting.loadPublicSettings(au.churchId)) || [];
      if (settings.some((s) => s.keyName === "directoryApprovalGroupId" && s.value)) return this.json({ error: "Family members are added through directory approval" }, 403);
      const self = this.repos.person.convertToModel(au.churchId, await this.repos.person.load(au.churchId, au.personId));
      if (!self?.householdId) return this.json({}, 401);
      const requested = clean(req.body?.householdRole, 10);
      // Household adults act for its children, so only one of them can add another; staff can change the role later.
      const role = ["Head", "Spouse"].includes(requested) && !HouseholdRole.isAdult(self) ? "Other" : requested;
      const last = clean(req.body?.last, 50) || self.name?.last || "";
      const person: Person = {
        churchId: au.churchId,
        householdId: self.householdId,
        householdRole: ["Head", "Spouse", "Child", "Other"].includes(role) ? role : "Other",
        name: { first, last, display: [first, last].filter(Boolean).join(" ") },
        contactInfo: {}
      };
      const prefix = clean(req.body?.prefix, 10);
      if (prefix) person.name.prefix = prefix;
      const mobilePhone = clean(req.body?.mobilePhone, 21);
      if (mobilePhone) person.contactInfo.mobilePhone = mobilePhone;
      const email = clean(req.body?.email, 100);
      if (email) person.contactInfo.email = email;
      const saved = await this.repos.person.save(person);
      // The caller just created this record in their own household, so they may give it a photo.
      if (PhotoDataUrl.isAcceptable(req.body?.photo, true)) await PersonHelper.savePhoto(au.churchId, saved, req.body.photo);
      await WebhookDispatcher.emit(au.churchId, "person.created", saved);
      return this.repos.person.convertToModelWithPermissions(au.churchId, saved, au.checkAccess(Permissions.people.edit));
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, Person[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const canEdit = au.checkAccess(Permissions.people.edit);
      const canEditSelf = au.checkAccess(Permissions.people.editSelf);
      const isSelfOnly = canEditSelf && Array.isArray(req.body) && req.body.length === 1 && req.body[0]?.id === au.personId;
      if (!canEdit && !isSelfOnly) return this.json({}, 401);
      // PersonRepo.save builds name.display, so a nameless person would fail there after its household was made.
      if (!Array.isArray(req.body) || req.body.some((p) => !p?.name || typeof p.name !== "object")) return this.json({ error: "Each person needs a name" }, 400);
      else {
        const promises: Promise<Person>[] = [];
        for (const person of req.body) {
          person.churchId = au.churchId;
          if (person.contactInfo === undefined) person.contactInfo = {};
          if (!canEdit) {
            const existing = this.repos.person.convertToModel(au.churchId, await this.repos.person.load(au.churchId, person.id));
            if (!existing) return this.json({}, 401);
            person.membershipStatus = existing.membershipStatus;
            person.householdId = existing.householdId;
            person.householdRole = existing.householdRole;
            person.campusId = existing.campusId;
            person.conversationId = existing.conversationId;
            person.donorNumber = existing.donorNumber;
            person.importKey = existing.importKey;
            // Admin-only safety flag (B1 Admin > Personal Details): a self-save must not clear it.
            person.disablePrivateMessages = existing.disablePrivateMessages;
          }
          const isNew = !person.id;
          if (isNew && !person.householdId) {
            const household: Household = { churchId: au.churchId, name: person.name?.last || person.name?.display || "" };
            await this.repos.household.save(household);
            person.householdId = household.id;
          }
          promises.push(
            this.repos.person.save(person).then(async (p) => {
              p.churchId = au.churchId;
              if (p.photo !== undefined && p.photo.startsWith("data:image/png;base64,")) await PersonHelper.savePhoto(au.churchId, p, p.photo);
              // Staff applying a directory update pass the approved pending photo's URL.
              else if (canEdit) await PersonHelper.applyPendingPhoto(au.churchId, p);
              // Create userChurch record if email matches a user and person is in groups
              if (p.email) await UserChurchHelper.createForPersonEmailUpdate(au.churchId, p.id, p.email);
              await WebhookDispatcher.emit(au.churchId, isNew ? "person.created" : "person.updated", p);
              return p;
            })
          );
        }
        return this.repos.person.convertAllToModelWithPermissions(au.churchId, await Promise.all(promises), au.checkAccess(Permissions.people.edit));
      }
    });
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.edit)) return this.json({}, 401);
      return this.deletePeople(au.churchId, [id]);
    });
  }

  // Moves everything recorded for one person onto another, then removes the emptied person.
  @httpPost("/merge")
  public async merge(req: express.Request<{}, {}, PersonMergeBody>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.edit)) return this.json({}, 401);
      const { winnerId, loserId, person } = req.body || {};
      if (!winnerId || !loserId || typeof winnerId !== "string" || typeof loserId !== "string") return this.json({ error: "winnerId and loserId are required" }, 400);
      if (winnerId === loserId) return this.json({ error: "A person cannot be merged with themselves" }, 400);
      if (loserId === au.personId) return this.json({ error: "You cannot remove your own person record" }, 400);
      if (person !== undefined && (!person || typeof person !== "object" || Array.isArray(person))) return this.json({ error: "person must be an object" }, 400);
      const [winner, loser] = await Promise.all([this.repos.person.load(au.churchId, winnerId), this.repos.person.load(au.churchId, loserId)]);
      if (!winner || !loser) return this.json({ error: "Person not found" }, 404);

      const denied = await this.mergeDeniedReason(au, loserId);
      if (denied) return this.json({ error: denied }, 401);
      // Lazy-load: the merge reaches into every module.
      const { PersonMergeHelper, PersonMergeNotFound } = await import("../helpers/PersonMergeHelper.js");
      try {
        return await PersonMergeHelper.merge(this.repos, au, { winnerId, loserId, person, managedFormIds: await this.loadManagedFormIds(au, loserId), ipAddress: LoginRateLimiter.getClientIp(req) });
      } catch (e) {
        // Someone else removed or merged one of them after the check above.
        if (e instanceof PersonMergeNotFound) return this.json({ error: "Person not found" }, 404);
        throw e;
      }
    });
  }

  @httpPost("/bulk-delete")
  public async bulkDelete(req: express.Request<{}, {}, BulkPersonDeleteRequest>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.edit)) return this.json({}, 401);

      const personIds = [...personIdSet(req.body?.personIds)];
      if (personIds.length === 0) return this.json({ error: "personIds is required" }, 400);

      const selection = await this.loadBulkPeople(au.churchId, personIds);
      if ("error" in selection) return this.json(selection, 404);
      const { existingPeople, existingIds } = selection;

      const batch = await this.repos.batch.create({ churchId: au.churchId, userId: au.id, source: "bulk-delete", label: `Bulk delete ${existingIds.length} people`, status: "open" });
      const resp = await this.deletePeople(au.churchId, existingIds, batch.id, existingPeople);
      await this.repos.batch.complete(au.churchId, batch.id, existingIds.length);
      return resp;
    });
  }

  // Renames one of the church's own membership statuses on every person who has it.
  // B1Admin saves the membershipStatuses setting alongside this call.
  @httpPost("/membershipStatus/rename")
  public async renameMembershipStatus(req: express.Request<{}, {}, { from?: string; to?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit) || !au.checkAccess(Permissions.people.edit)) return this.json({}, 401);
      const from = typeof req.body?.from === "string" ? req.body.from.trim() : "";
      const to = typeof req.body?.to === "string" ? req.body.to.trim() : "";
      if (!from || !to) return this.json({ error: "from and to are required" }, 400);
      if (to.length > MembershipStatusHelper.MAX_NAME_LENGTH) return this.json({ error: "Name is too long" }, 400);
      if (MembershipStatusHelper.isBuiltIn(from) || MembershipStatusHelper.isBuiltIn(to)) return this.json({ error: "Built-in statuses cannot be renamed" }, 400);
      const count = await this.repos.person.renameMembershipStatus(au.churchId, from, to);
      return this.json({ success: true, count });
    });
  }

  @httpPost("/bulk-update")
  public async bulkUpdate(req: express.Request<{}, {}, BulkPersonUpdateRequest>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.edit)) return this.json({}, 401);

      const personIds = [...personIdSet(req.body?.personIds)];
      if (personIds.length === 0) return this.json({ error: "personIds is required" }, 400);

      const allowedFields = ["membershipStatus", "maritalStatus", "gender", "optedOut", "campusId", "grade", "school"];
      const updates: Record<string, unknown> = {};
      const rawUpdates: Record<string, unknown> = req.body?.updates || {};
      allowedFields.forEach((field) => {
        if (rawUpdates[field] !== undefined) updates[field] = rawUpdates[field];
      });
      if (Object.keys(updates).length === 0) return this.json({ error: "updates is required" }, 400);

      const selection = await this.loadBulkPeople(au.churchId, personIds);
      if ("error" in selection) return this.json(selection, 404);
      const { existingPeople, existingIds } = selection;

      const batch = await this.repos.batch.create({ churchId: au.churchId, userId: au.id, source: "bulk-update", label: `Bulk update ${existingIds.length} people`, status: "open" });

      await this.repos.person.updateFieldsByIds(au.churchId, existingIds, updates);

      for (const person of existingPeople) {
        await WebhookDispatcher.emit(au.churchId, "person.updated", { ...person, ...updates, churchId: au.churchId });
      }

      await this.repos.batch.complete(au.churchId, batch.id, existingIds.length);
      return this.json({ success: true, updatedIds: existingIds, count: existingIds.length, batchId: batch.id });
    });
  }

  private async loadBulkPeople(churchId: string, personIds: string[]) {
    const existingPeople = await this.repos.person.loadByIds(churchId, personIds);
    const found = new Set(existingPeople.map((person) => person.id).filter(Boolean));
    if (!found.size) return { error: "No matching people found" };

    const missingIds = personIds.filter((id) => !found.has(id));
    if (missingIds.length) return { error: "Some people were not found", missingIds };
    return { existingPeople, existingIds: [...found] };
  }

  private async deletePeople(churchId: string, personIds: string[], batchId?: string, people?: { id?: string; email?: string }[]) {
    // Emails captured pre-delete so sync connectors (Mailchimp) can locate the subscriber to archive.
    const emailById = new Map<string, string>();
    try {
      const rows = people ?? await this.repos.person.loadByIds(churchId, personIds);
      for (const row of rows ?? []) if (row?.email) emailById.set(row.id, row.email);
    } catch { /* delete proceeds; destroy events just go out without emails */ }

    if (personIds.length === 1) {
      await this.repos.person.delete(churchId, personIds[0]);
    } else {
      await this.repos.person.deleteByIds(churchId, personIds);
    }

    for (const id of personIds) await WebhookDispatcher.emit(churchId, "person.destroyed", { id, churchId, email: emailById.get(id) });

    await this.repos.household.deleteUnused(churchId);
    return this.json({ success: true, deletedIds: personIds, count: personIds.length, batchId });
  }

  // A merge reads the person's groups, attendance, gifts and form answers and rewrites the ones that exist, so the caller
  // needs the same rights as for doing that one record at a time. Rows kept only by person id (notes, documents, serving,
  // pledges...) need no more than people.edit: nothing in them is shown to the caller or taken from the request.
  private async mergeDeniedReason(au: AuthenticatedUser, loserId: string): Promise<string | null> {
    const P = Permissions;
    const canRead = au.checkAccess(P.people.view) && au.checkAccess(P.groupMembers.view) && au.checkAccess(P.attendance.view) && au.checkAccess(P.donations.view)
      && (au.checkAccess(P.forms.admin) || au.checkAccess(P.forms.edit));
    if (!canRead) return "Merging people needs access to groups, attendance, donations and forms";
    const { getAttendanceModuleGateway, getGivingModuleGateway } = await import("../../../shared/modules/index.js");
    if (!au.checkAccess(P.groupMembers.edit) && (await this.repos.groupMember.loadForPerson(au.churchId, loserId)).length > 0) return "You cannot change this person's groups";
    if (!au.checkAccess(P.attendance.edit) && (await getAttendanceModuleGateway().loadVisitsByPerson(au.churchId, loserId)).length > 0) return "You cannot change this person's attendance";
    if (!(await getGivingModuleGateway().canReassignDonations(au, loserId))) return "You cannot change this person's donations";

    const submissions: FormSubmission[] = await this.repos.formSubmission.loadForContent(au.churchId, "person", loserId);
    for (const formId of ArrayHelper.getUnique(submissions.map((s) => s.formId))) {
      // formAccess also refuses a form that has since been deleted, which must not block an admin.
      if (!au.checkAccess(P.forms.admin) && !(await this.formAccess(au, formId))) return "You cannot change this person's form submissions";
    }
    // Values in fields the caller cannot see still move, unseen. One they can see but not edit stops the merge.
    const values = (await this.repos.personFieldValue.loadForPerson(au.churchId, loserId)).filter((v) => !!v.value);
    if (values.length > 0) {
      const fields = this.repos.customField.convertAllToModel(await this.repos.customField.loadByIds(au.churchId, ArrayHelper.getUnique(values.map((v) => v.fieldId))));
      const locked = fields.find((f) => CustomFieldPermissionHelper.canViewField(au, f) && !CustomFieldPermissionHelper.canEditField(au, f));
      if (locked) return `You can't edit "${locked.name}"`;
    }
    return null;
  }

  private async loadManagedFormIds(au: AuthenticatedUser, personId: string): Promise<string[]> {
    const permissions = await this.repos.memberPermission.loadFormsByPerson(au.churchId, personId) as { contentId?: string }[];
    const result: string[] = [];
    for (const formId of ArrayHelper.getUnique(permissions.map((p) => p.contentId).filter(Boolean))) {
      if (await this.formAccess(au, formId)) result.push(formId);
    }
    return result;
  }

  private async appendFormSubmissions(churchId: string, person: Person, repos: Repos) {
    const submissions: FormSubmission[] = repos.formSubmission.convertAllToModel(churchId, await repos.formSubmission.loadForContent(churchId, "person", person.id));
    if (submissions.length > 0) {
      const formIds: string[] = [];
      submissions.forEach((s) => {
        if (formIds.indexOf(s.formId) === -1) formIds.push(s.formId);
      });
      const forms: Form[] = repos.form.convertAllToModel(churchId, await repos.form.loadByIds(churchId, formIds));

      person.formSubmissions = [];
      submissions.forEach((s) => {
        forms.forEach((f) => {
          if (f.id === s.formId) s.form = f;
        });
        if (s.form !== undefined) person.formSubmissions.push(s);
      });
    }
  }

  private canLookupNames(au: AuthenticatedUser) {
    return !!au?.id && Array.isArray(au.permissions) && au.permissions.length > 0;
  }

  private async lookupNames(au: AuthenticatedUser, ids: string[]) {
    if (!this.canLookupNames(au)) return this.json({}, 401);
    const unique: string[] = [];
    ids.forEach((id) => {
      const trimmed = typeof id === "string" ? id.trim() : "";
      if (trimmed && unique.indexOf(trimmed) === -1) unique.push(trimmed);
    });
    if (unique.length === 0) return [];
    const data = await this.repos.person.loadByIds(au.churchId, unique);
    const basic = this.repos.person.convertAllToBasicModel(au.churchId, data) as Person[];
    const rowById = new Map(data.map((d) => [d.id, d]));
    return basic.map((p) => ({ id: p.id, name: { display: p.name?.display || "", first: rowById.get(p.id)?.firstName || "", last: rowById.get(p.id)?.lastName || "" }, photo: p.photo || "" }));
  }

  private async filterPeople(people: Person[], au: AuthenticatedUser) {
    if (au.checkAccess(Permissions.people.view)) return people;
    else {
      const directoryVisibility = await this.getDirectoryVisibilitySetting(au.churchId);
      const statusConfig: MembershipStatusConfig = await MembershipStatusHelper.load(au.churchId, this.repos);
      const result: Person[] = [];
      people.forEach((p) => {
        if (p.optedOut) return;
        if (this.shouldShowInDirectory(MembershipStatusHelper.resolve(p.membershipStatus, statusConfig), directoryVisibility)) result.push(p);
      });
      // List payloads carry full contactInfo; apply the same per-field visibility rules as GET /people/:id.
      const visible = await ContactVisibilityHelper.redactAll(au, result, this.repos);
      // People Edit keeps the full record: a client may post it back, and a missing field would be saved as blank.
      return au.checkAccess(Permissions.people.edit) ? visible : visible.map((p) => this.toDirectoryEntry(p));
    }
  }

  // A match on an address the person hides would confirm it.
  private visibleEmailMatches(people: Person[], email: string | undefined, au: AuthenticatedUser): Person[] {
    if (!email || au.checkAccess(Permissions.people.view)) return people;
    return people.filter((p) => (p.contactInfo?.email || "").toLowerCase().includes(email.toLowerCase()));
  }

  // What the member directory shows and groups by; nothing else from the record.
  private toDirectoryEntry(p: Person): Person {
    return {
      id: p.id,
      name: p.name,
      contactInfo: p.contactInfo,
      photo: p.photo,
      photoUpdated: p.photoUpdated,
      membershipStatus: p.membershipStatus,
      householdId: p.householdId,
      householdRole: p.householdRole,
      allowDirectMessages: p.allowDirectMessages
    };
  }

  // membershipStatus is a base status (callers resolve a church's own status first).
  private shouldShowInDirectory(membershipStatus: string, directoryVisibility: string): boolean {
    return MembershipStatusHelper.directoryStatuses(directoryVisibility).includes(membershipStatus);
  }

  private async getDirectoryVisibilitySetting(churchId: string): Promise<string> {
    const churchSettings = this.repos.setting.convertAllToModel(churchId, await this.repos.setting.loadPublicSettings(churchId));
    const publicSettings: Record<string, string> = {};
    churchSettings?.forEach((s) => { publicSettings[s.keyName] = s.value; });
    return publicSettings?.directoryVisibility || "Members";
  }

  private async getMessagingMinimumAge(churchId: string): Promise<number> {
    const churchSettings = this.repos.setting.convertAllToModel(churchId, await this.repos.setting.loadPublicSettings(churchId));
    let value: string | null = null;
    churchSettings?.forEach((s) => { if (s.keyName === "messagingMinimumAge") value = s.value; });
    return MessagingSafetyHelper.parseMinimumAge(value);
  }

  // Stamps the derived allowDirectMessages flag so clients never do age math or fetch settings.
  // sources must carry birthDate/householdRole/disablePrivateMessages (raw rows for basic models, the models themselves otherwise).
  // The per-person "Disable private messages" flag applies even when the minimum-age rule is Off.
  private async appendAllowDirectMessages(models: Person[], sources: (MessagingSafetyPerson & { id?: string })[], au: AuthenticatedUser): Promise<Person[]> {
    const minimumAge = await this.getMessagingMinimumAge(au.churchId);
    const viewer = au.personId ? await this.repos.person.load(au.churchId, au.personId) : null;
    const viewerRestricted = MessagingSafetyHelper.isRestricted(viewer as MessagingSafetyPerson, minimumAge);
    const byId = new Map<string, MessagingSafetyPerson>();
    sources.forEach((s) => { if (s?.id) byId.set(s.id, s); });
    models.forEach((m) => { m.allowDirectMessages = !viewerRestricted && !MessagingSafetyHelper.isRestricted(byId.get(m.id) || null, minimumAge); });
    return models;
  }

  // One public-settings read gives both the opt-in switch and the sign-up checklist.
  private async loadGuestRegistrationSettings(churchId: string): Promise<{ enabled: boolean, modes: GuestFieldModes }> {
    const church = await this.repos.church.loadById(churchId);
    if (!church || church.archivedDate) return { enabled: false, modes: GuestRegistrationHelper.parseModes(null) };
    const rows = this.repos.setting.convertAllToModel(churchId, await this.repos.setting.loadPublicSettings(churchId));
    let enabled = false;
    let fields: string = null;
    rows?.forEach((s) => {
      if (s.keyName === "enableQRGuestRegistration") enabled = s.value === "true";
      if (s.keyName === "guestRegistrationFields") fields = s.value;
    });
    return { enabled, modes: GuestRegistrationHelper.parseModes(fields) };
  }

  // The group and the record-attendance switch are private settings the admin picks, so a guest can never choose them.
  private async loadGuestRegistrationGroup(churchId: string): Promise<{ groupId: string | undefined, recordAttendance: boolean }> {
    const rows = await this.repos.setting.loadAll(churchId);
    const groupId = rows?.find((s) => s.keyName === "guestRegistrationGroupId")?.value || undefined;
    const recordAttendance = rows?.find((s) => s.keyName === "guestRegistrationRecordAttendance")?.value === "true";
    return { groupId, recordAttendance };
  }

  // A check-in volunteer without View People gets the kiosk's scoped person reads (convertToCheckinModel).
  private isCheckinOnly(au: AuthenticatedUser): boolean {
    return !au.checkAccess(Permissions.people.view) && !au.checkAccess(Permissions.people.edit) && au.checkAccess(Permissions.attendance.checkin);
  }

  // The directory gate follows the church's configured directoryVisibility tier
  // (Staff / Members / Regular Attendees / Everyone), not a fixed Member-or-Staff check.
  // "Staff" is labelled Admins Only: callers already let People View through, so nobody else gets in.
  private async canViewDirectory(au: AuthenticatedUser): Promise<boolean> {
    // Visibility is a tenant setting. Sign-in and church selection must precede its lookup.
    if (!au.id || !au.churchId || au.churchId === "0") return false;
    const directoryVisibility = await this.getDirectoryVisibilitySetting(au.churchId);
    if (directoryVisibility === "Staff") return false;
    return this.shouldShowInDirectory(au.membershipStatus, directoryVisibility);
  }
}
