import { engagementDirectory } from "../../modules/membership/repositories/EngagementRepo.js";
import { sql } from "kysely";
import { PersonHelper } from "@churchapps/apihelper";
import { RepoManager } from "../infrastructure/RepoManager.js";
import { DynamicDatabase, KyselyPool } from "../infrastructure/KyselyPool.js";
import { WebhookDispatcher } from "../webhooks/WebhookDispatcher.js";
import { GdprErasureHelper } from "../../modules/membership/helpers/GdprErasureHelper.js";
import { HouseholdActorHelper, type ActForPerson, type ChildParent } from "../../modules/membership/helpers/HouseholdActorHelper.js";
import { MembershipStatusHelper } from "../../modules/membership/helpers/MembershipStatusHelper.js";
import { CustomFieldHelper } from "../../modules/membership/helpers/CustomFieldHelper.js";
import { CustomFieldPermissionHelper } from "../../modules/membership/helpers/CustomFieldPermissionHelper.js";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Repos as MembershipRepos } from "../../modules/membership/repositories/index.js";
import { demoStore } from "../infrastructure/demo/ChurchStore.js";

export type { ChildParent };

// Gateway contract; Db impl is swappable for HTTP if ever separate service.

interface ConditionInput {
  churchId: string;
  field: string;
  operator: string;
  value?: string;
  fieldData?: string;
}

interface GuestInfo {
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
}

export interface MembershipModuleGateway {
  engagementDirectory: typeof engagementDirectory;
  loadIdsMatchingCondition(condition: ConditionInput): Promise<string[]>;
  loadPeople(churchId: string, personIds: string[]): Promise<{ id: string; displayName: string; photo?: string }[]>;
  loadGroupMembersForPerson(churchId: string, personId: string): Promise<{ groupId: string; leader?: boolean | number }[]>;
  loadGroupMemberPersonIds(churchId: string, groupId: string): Promise<string[]>;
  loadGroupLeaderPersonIds(churchId: string, groupId: string): Promise<string[]>;
  loadPersonIdsWithPermission(churchId: string, contentType: string, action: string): Promise<string[]>;
  // Sign-in emails of everyone who can change church settings, whether or not they are linked to a person.
  loadSettingsAdminEmails(churchId: string): Promise<string[]>;
  loadHouseholdPeople(churchId: string, personIds: string[]): Promise<{ id: string; householdId: string }[]>;
  loadChurch(churchId: string): Promise<{ id: string; name: string; subDomain: string; timeZone?: string; country?: string } | null>;
  // Notes in the login records that a church used one of our apps, with or without someone signed in.
  logAppUse(churchId: string, appName: string): Promise<void>;
  // The first campus (lowest id) with a time zone, for churches whose own timeZone was never set.
  loadCampusTimeZone(churchId: string): Promise<string | null>;
  // Every campus that has a time zone, keyed by campus id.
  loadCampusTimeZones(churchId: string): Promise<Record<string, string>>;
  loadGroup(churchId: string, groupId: string): Promise<{ id: string; name: string; categoryName?: string; tags?: string; discussionsEnabled?: boolean | number; announcementsEnabled?: boolean | number } | null>;
  searchPersonByEmail(churchId: string, email: string): Promise<{ id: string; householdId: string; email: string }[]>;
  loadPerson(churchId: string, personId: string): Promise<{
    id: string; householdId: string; email: string; firstName?: string; lastName?: string; displayName?: string; mobilePhone?: string;
    optedOut?: boolean | number; smsOptedOut?: boolean | number; disablePrivateMessages?: boolean | number; donorNumber?: string;
    membershipStatus?: string; gender?: string; maritalStatus?: string; birthDate?: Date; householdRole?: string;
  } | null>;
  getOrCreateGuestPerson(churchId: string, guestInfo: GuestInfo): Promise<{ personId: string; householdId: string; email: string }>;
  // Idempotent: adds the person to the group only if not already a member.
  addGroupMember(churchId: string, groupId: string, personId: string): Promise<void>;
  // Idempotent: removes the person's membership row(s) for the group.
  removeGroupMember(churchId: string, groupId: string, personId: string): Promise<void>;
  // field is a built-in people column or "personField_<fieldId>" for one of the church's custom fields.
  setPersonField(churchId: string, personId: string, field: string, value: string): Promise<void>;
  // Whether au may have an automation write these person fields: 400 for a custom field not in au's church,
  // 403 without the custom field's own edit permission, null when allowed (built-in fields are not checked here).
  personFieldWriteBlocked(au: AuthenticatedUser, fields: string[]): Promise<400 | 403 | null>;
  // Of the custom field changes a member asked for on their own profile, the ones their church lets members make
  // and whose value fits the field. Each kept row's value becomes the text that will be stored.
  keepMemberCustomChanges<T extends { key: string; value?: unknown }>(churchId: string, rows: T[]): Promise<(T & { value: string })[]>;
  loadPeopleForAutomation(churchId: string): Promise<{ id: string; displayName: string; membershipStatus?: string; gender?: string; maritalStatus?: string }[]>;
  loadList(churchId: string, listId: string): Promise<{ id: string; name: string } | null>;
  loadListMemberPersonIds(churchId: string, listId: string): Promise<string[]>;
  loadSetting(churchId: string, keyName: string): Promise<string | null>;
  // Every church's row for one key (inside a church scan, just that church's).
  loadSettingsByKey(keyName: string): Promise<{ churchId?: string; value?: string }[]>;
  // The built-in membership statuses followed by the church's own.
  loadMembershipStatusOptions(churchId: string): Promise<{ value: string; label: string }[]>;
  // Saves a church setting that is not public (public stays NULL).
  saveSetting(churchId: string, keyName: string, value: string): Promise<void>;
  loadGroupsForCheckin(churchId: string, groupIds: string[]): Promise<CheckinGroup[]>;
  loadActiveGroupIds(churchId: string, ids: string[]): Promise<string[]>;
  loadHouseholdAdults(churchId: string, personIds: string[]): Promise<HouseholdAdult[]>;
  // Everyone the households of these people have marked as not allowed to pick up.
  loadNotAuthorizedPickups(churchId: string, personIds: string[]): Promise<{ name: string; personId?: string }[]>;
  // The household's Head (other than the person), or null.
  loadHouseholdHead(churchId: string, personId: string): Promise<HouseholdHead | null>;
  // The children in this person's household they may act for; empty unless they are its Head or Spouse.
  loadActFor(churchId: string, personId: string): Promise<ActForPerson[]>;
  // The parents who may act for any of these people.
  loadParents(churchId: string, personIds: string[]): Promise<ChildParent[]>;
  anonymizePerson(churchId: string, personId: string): Promise<void>;
}

interface CheckinGroup {
  id: string;
  name: string;
  capacity?: number;
  guestCapacity?: number;
  checkinClosed: boolean;
  volunteerRatio?: number;
  minVolunteers?: number;
}

interface CheckinGroupRow {
  id: string;
  name: string;
  capacity?: number | null;
  guestCapacity?: number | null;
  checkinClosed?: boolean | number;
  volunteerRatio?: number | null;
  minVolunteers?: number | null;
}

interface HouseholdAdultRow {
  id: string;
  displayName?: string;
  mobilePhone?: string;
  smsOptedOut?: boolean | number;
}

export interface HouseholdAdult {
  personId: string;
  name: string;
  mobilePhone: string;
  smsOptedOut: boolean;
}

export interface HouseholdHead {
  personId: string;
  name: string;
  email: string;
  mobilePhone: string;
  smsOptedOut: boolean;
}

class MembershipModuleGatewayDb implements MembershipModuleGateway {
  public engagementDirectory = engagementDirectory;
  private static readonly ALLOWED_FIELDS = new Set([
    "firstName",
    "lastName",
    "middleName",
    "nickName",
    "displayName",
    "email",
    "homePhone",
    "workPhone",
    "mobilePhone",
    "birthDate",
    "anniversary",
    "membershipStatus",
    "gender",
    "city",
    "state",
    "zip",
    "maritalStatus"
  ]);
  // Stored as "2026-01-01" or "2026-01-01 00:00:00", so compare the day alone.
  private static readonly DATE_FIELDS = new Set(["birthDate", "anniversary"]);
  // Same prefix list rules and advanced search use to address a custom field.
  private static readonly CUSTOM_FIELD_PREFIX = "personField_";
  private static readonly ALLOWED_OPERATORS = new Set(["=", "!=", ">", "<", ">=", "<=", "LIKE"]);
  // Text operators offered by the B1Admin condition editor, mapped to LIKE patterns.
  private static readonly TEXT_OPERATORS = new Map<string, (v: string) => string>([
    ["contains", (v) => `%${v}%`],
    ["startsWith", (v) => `${v}%`],
    ["endsWith", (v) => `%${v}`]
  ]);

  // Untyped schema: these queries compare tinyint flags (removed, leader) to 0/1 literals.
  private getDb() {
    return KyselyPool.getDb<DynamicDatabase>("membership");
  }

  private async repos() {
    return RepoManager.getRepos<MembershipRepos>("membership");
  }

  private getDBField(condition: ConditionInput) {
    if (!MembershipModuleGatewayDb.ALLOWED_FIELDS.has(condition.field)) {
      throw new Error(`Invalid condition field: ${condition.field}`);
    }
    const fieldData = condition.fieldData ? JSON.parse(condition.fieldData) : {};
    let result = condition.field;
    switch (fieldData.datePart) {
      case "dayOfWeek": result = "dayOfWeek(" + condition.field + ")"; break;
      case "dayOfMonth": result = "dayOfMonth(" + condition.field + ")"; break;
      case "month": result = "month(" + condition.field + ")"; break;
      case "years": result = "TIMESTAMPDIFF(YEAR, " + condition.field + ", CURDATE())"; break;
    }
    return result;
  }

  private getDBValue(condition: ConditionInput) {
    let result = condition.value;
    switch (condition.value) {
      case "{currentDay}": result = new Date().getDate().toString(); break;
      case "{currentMonth}": result = (new Date().getMonth() + 1).toString(); break;
      case "{prevMonth}":
      case "{previousMonth}":
        result = new Date().getMonth().toString();
        if (result === "0") result = "12";
        break;
      case "{nextMonth}":
        result = (new Date().getMonth() + 2).toString();
        if (result === "13") result = "1";
        break;
    }
    return result;
  }

  public async loadIdsMatchingCondition(condition: ConditionInput): Promise<string[]> {
    const likePattern = MembershipModuleGatewayDb.TEXT_OPERATORS.get(condition.operator);
    if (!likePattern && !MembershipModuleGatewayDb.ALLOWED_OPERATORS.has(condition.operator)) {
      throw new Error(`Invalid condition operator: ${condition.operator}`);
    }
    const dbField = this.getDBField(condition);
    let dbValue: string | number = this.getDBValue(condition);
    let operator = condition.operator;
    const isDay = dbField === condition.field && MembershipModuleGatewayDb.DATE_FIELDS.has(dbField);
    if (likePattern) {
      operator = "LIKE";
      dbValue = likePattern((dbValue || "").replace(/[\\%_]/g, "\\$&"));
    } else if (dbField !== condition.field) {
      // getDBField only wraps the field for a date part, and date parts are numbers. Bind a number: SQLite never equals 12 and '12'.
      const n = Number(String(dbValue ?? "").trim() || NaN);
      if (!Number.isFinite(n)) return [];
      dbValue = n;
    }

    const rows = (await this.getDb().selectFrom("people")
      .select("id")
      .where("churchId", "=", condition.churchId)
      .where("removed", "=", 0)
      .where(sql<boolean>`${sql.raw(isDay ? `date(${dbField})` : dbField)} ${sql.raw(operator)} ${dbValue}`)
      .execute()) as { id: string }[];

    return rows.map((r) => r.id);
  }

  public async loadPeople(churchId: string, personIds: string[]): Promise<{ id: string; displayName: string; photo?: string }[]> {
    if (personIds.length === 0) return [];
    const rows = await this.getDb().selectFrom("people")
      .select(["id", "displayName", "photoUpdated"])
      .where("churchId", "=", churchId)
      .where("removed", "=", 0)
      .where("id", "in", personIds)
      .orderBy("lastName").orderBy("firstName")
      .execute() as { id: string; displayName: string; photoUpdated?: Date }[];
    return rows.map((r) => ({ id: r.id, displayName: r.displayName, photo: PersonHelper.getPhotoPath(churchId, r) }));
  }

  public async loadGroupMembersForPerson(churchId: string, personId: string): Promise<{ groupId: string; leader?: boolean | number }[]> {
    const repos = await this.repos();
    const members = await repos.groupMember.loadForPerson(churchId, personId);
    return Array.isArray(members) ? members : [];
  }

  public async loadGroupMemberPersonIds(churchId: string, groupId: string): Promise<string[]> {
    const rows = (await this.getDb().selectFrom("groupMembers")
      .select("personId")
      .where("churchId", "=", churchId)
      .where("groupId", "=", groupId)
      .execute()) as { personId: string }[];
    return rows.map((r) => r.personId).filter((id) => !!id);
  }

  public async loadGroupLeaderPersonIds(churchId: string, groupId: string): Promise<string[]> {
    const rows = (await this.getDb().selectFrom("groupMembers")
      .select("personId")
      .where("churchId", "=", churchId)
      .where("groupId", "=", groupId)
      .where("leader", "=", 1)
      .execute()) as { personId: string }[];
    return rows.map((r) => r.personId).filter((id) => !!id);
  }

  public async loadSettingsAdminEmails(churchId: string): Promise<string[]> {
    const store = demoStore();
    const loadRoleUsers = () => sql<{ userId: string }>`
      SELECT DISTINCT rm.userId
      FROM roleMembers rm
      INNER JOIN roles r ON r.id = rm.roleId AND r.churchId = rm.churchId
      INNER JOIN rolePermissions rp ON rp.churchId = rm.churchId AND (rp.roleId = r.id OR rp.roleId IS NULL)
      WHERE rm.churchId = ${churchId}
        AND ((rp.contentType = 'Domain' AND rp.action = 'Admin') OR (rp.contentType = 'Settings' AND rp.action = 'Edit'))
    `.execute(this.getDb());
    const { rows } = (await store?.assigned(churchId)) ? await store.run(churchId, loadRoleUsers) : await loadRoleUsers();
    const userIds = rows.map(({ userId }) => userId).filter(Boolean);
    if (userIds.length === 0) return [];
    const users = (await this.getDb().selectFrom("users").select("email").where("id", "in", userIds).execute()) as { email: string }[];
    return [...new Set(users.map(({ email }) => email?.trim().toLowerCase()).filter(Boolean))];
  }

  public async loadPersonIdsWithPermission(churchId: string, contentType: string, action: string): Promise<string[]> {
    const store = demoStore();
    if (await store?.assigned(churchId)) {
      const loadRoleUsers = () => sql<{ userId: string }>`
        SELECT DISTINCT rm.userId
        FROM roleMembers rm
        INNER JOIN roles r ON r.id = rm.roleId AND r.churchId = rm.churchId
        INNER JOIN rolePermissions rp ON rp.churchId = rm.churchId AND (rp.roleId = r.id OR rp.roleId IS NULL)
        WHERE rm.churchId = ${churchId} AND rp.contentType = ${contentType} AND rp.action = ${action}
      `.execute(this.getDb());
      const { rows } = await store.run(churchId, loadRoleUsers);
      const userIds = rows.map(({ userId }) => userId).filter(Boolean);
      if (!userIds.length) return [];
      const links = await this.getDb().selectFrom("userChurches").select("personId")
        .where("churchId", "=", churchId).where("userId", "in", userIds).execute() as { personId: string }[];
      const personIds = [...new Set(links.map(({ personId }) => personId).filter(Boolean))];
      if (!personIds.length) return [];
      const people = await store.run(churchId, () => this.getDb().selectFrom("people").select("id")
        .where("churchId", "=", churchId).where("id", "in", personIds)
        .where(sql<boolean>`(removed = 0 OR removed IS NULL)`).execute()) as { id: string }[];
      return people.map(({ id }) => id);
    }
    const result = await sql<{ id: string }>`
      SELECT DISTINCT p.id
      FROM roleMembers rm
      INNER JOIN roles r ON r.id = rm.roleId
      INNER JOIN rolePermissions rp ON (rp.roleId = r.id OR (rp.roleId IS NULL AND rp.churchId = rm.churchId))
      INNER JOIN userChurches uc ON uc.userId = rm.userId AND uc.churchId = r.churchId
      INNER JOIN people p ON p.id = uc.personId AND p.churchId = uc.churchId AND (p.removed = 0 OR p.removed IS NULL)
      WHERE r.churchId = ${churchId}
        AND rp.contentType = ${contentType}
        AND rp.action = ${action}
    `.execute(this.getDb());
    return result.rows.map((r) => r.id).filter((id) => !!id);
  }

  public async loadHouseholdPeople(churchId: string, personIds: string[]): Promise<{ id: string; householdId: string }[]> {
    if (personIds.length === 0) return [];
    const seeds = (await this.getDb().selectFrom("people")
      .select(["id", "householdId"])
      .where("churchId", "=", churchId)
      .where("removed", "=", 0)
      .where("id", "in", personIds)
      .execute()) as { id: string; householdId: string }[];
    const householdIds = [...new Set(seeds.map((p) => p.householdId).filter((id) => !!id))];
    if (householdIds.length === 0) return seeds;
    return this.getDb().selectFrom("people")
      .select(["id", "householdId"])
      .where("churchId", "=", churchId)
      .where("removed", "=", 0)
      .where("householdId", "in", householdIds)
      .execute() as Promise<{ id: string; householdId: string }[]>;
  }

  public async loadChurch(churchId: string) {
    const repos = await this.repos();
    return (await repos.church.loadById(churchId)) ?? null;
  }

  public async loadCampusTimeZone(churchId: string) {
    const row = await this.getDb().selectFrom("campuses")
      .select("timezone")
      .where("churchId", "=", churchId)
      .where("removed", "=", 0)
      .where("timezone", "is not", null)
      .where("timezone", "<>", "")
      .orderBy("id")
      .executeTakeFirst();
    return (row?.timezone as string) || null;
  }

  public async logAppUse(churchId: string, appName: string) {
    await (await this.repos()).accessLog.create({ churchId, appName });
  }

  public async loadCampusTimeZones(churchId: string) {
    const rows = (await this.getDb().selectFrom("campuses")
      .select(["id", "timezone"])
      .where("churchId", "=", churchId)
      .where("removed", "=", 0)
      .where("timezone", "is not", null)
      .where("timezone", "<>", "")
      .execute()) as { id: string; timezone: string }[];
    const result: Record<string, string> = {};
    rows.forEach((r) => (result[r.id] = r.timezone));
    return result;
  }

  public async loadGroup(churchId: string, groupId: string) {
    const repos = await this.repos();
    return (await repos.group.load(churchId, groupId)) ?? null;
  }

  public async searchPersonByEmail(churchId: string, email: string) {
    const repos = await this.repos();
    return (await repos.person.searchEmail(churchId, email)) ?? [];
  }

  public async loadPerson(churchId: string, personId: string) {
    const repos = await this.repos();
    return (await repos.person.load(churchId, personId)) ?? null;
  }

  public async getOrCreateGuestPerson(churchId: string, guestInfo: GuestInfo) {
    const repos = await this.repos();
    const email = (guestInfo.email || "").trim();
    const existing = email
      ? await this.getDb().selectFrom("people").select(["id", "householdId", "email"])
        .where("churchId", "=", churchId)
        .where("email", "=", email)
        .where("removed", "=", false)
        .executeTakeFirst() as { id: string; householdId: string; email: string } | undefined
      : null;
    if (existing) return { personId: existing.id, householdId: existing.householdId, email: existing.email };
    const household = await repos.household.save({ churchId, name: guestInfo.lastName });
    // PersonRepo.save maps only the nested name/contactInfo shapes to columns.
    const person = await repos.person.save({
      churchId,
      name: { first: guestInfo.firstName, last: guestInfo.lastName },
      contactInfo: { email: guestInfo.email, mobilePhone: guestInfo.phone || null },
      householdId: household.id,
      householdRole: "Head",
      membershipStatus: "Guest"
    });
    await WebhookDispatcher.emit(churchId, "person.created", person);
    return { personId: person.id, householdId: household.id, email: guestInfo.email };
  }

  public async addGroupMember(churchId: string, groupId: string, personId: string): Promise<void> {
    const repos = await this.repos();
    const existing = await repos.groupMember.loadForPerson(churchId, personId);
    if (Array.isArray(existing) && existing.some((m) => m.groupId === groupId)) return;
    await repos.groupMember.save({ churchId, groupId, personId, leader: false });
    await repos.groupMemberHistory.log(churchId, groupId, personId, "joined");
    await WebhookDispatcher.emit(churchId, "group.member.added", { churchId, groupId, personId });
  }

  public async removeGroupMember(churchId: string, groupId: string, personId: string): Promise<void> {
    const result = await this.getDb().deleteFrom("groupMembers")
      .where("churchId", "=", churchId)
      .where("groupId", "=", groupId)
      .where("personId", "=", personId)
      .execute();
    const deleted = Number(result?.[0]?.numDeletedRows ?? 0);
    if (deleted > 0) {
      await (await this.repos()).groupMemberHistory.log(churchId, groupId, personId, "left");
      await WebhookDispatcher.emit(churchId, "group.member.removed", { churchId, groupId, personId });
    }
  }

  public async loadPeopleForAutomation(churchId: string) {
    return this.getDb().selectFrom("people")
      .select(["id", "displayName", "membershipStatus", "gender", "maritalStatus"])
      .where("churchId", "=", churchId)
      .where("removed", "=", 0)
      .execute() as Promise<{ id: string; displayName: string; membershipStatus?: string; gender?: string; maritalStatus?: string }[]>;
  }

  public async loadList(churchId: string, listId: string) {
    const row = await this.getDb().selectFrom("lists")
      .select(["id", "name"])
      .where("churchId", "=", churchId)
      .where("id", "=", listId)
      .executeTakeFirst() as { id: string; name: string } | undefined;
    return row ?? null;
  }

  public async loadListMemberPersonIds(churchId: string, listId: string): Promise<string[]> {
    const rows = (await this.getDb().selectFrom("listMembers")
      .select("personId")
      .where("churchId", "=", churchId)
      .where("listId", "=", listId)
      .execute()) as { personId: string }[];
    return rows.map((r) => r.personId).filter((id) => !!id);
  }

  public async loadMembershipStatusOptions(churchId: string): Promise<{ value: string; label: string }[]> {
    return MembershipStatusHelper.options(MembershipStatusHelper.parse(await this.loadSetting(churchId, MembershipStatusHelper.SETTING_KEY)));
  }

  public async loadSetting(churchId: string, keyName: string): Promise<string | null> {
    const row = await this.getDb().selectFrom("settings")
      .select("value")
      .where("churchId", "=", churchId)
      .where("keyName", "=", keyName)
      .executeTakeFirst();
    return (row?.value as string) ?? null;
  }

  public async loadSettingsByKey(keyName: string): Promise<{ churchId?: string; value?: string }[]> {
    const repos = await this.repos();
    return repos.setting.loadAllByKeyName(keyName);
  }

  public async saveSetting(churchId: string, keyName: string, value: string): Promise<void> {
    const repos = await this.repos();
    await repos.setting.save({ churchId, keyName, value });
  }

  public async loadActiveGroupIds(churchId: string, ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const rows = (await this.getDb().selectFrom("groups")
      .select(["id"])
      .where("churchId", "=", churchId)
      .where("id", "in", ids)
      .where("removed", "=", false)
      .execute()) as { id: string }[];
    return rows.map((r) => r.id);
  }

  public async loadGroupsForCheckin(churchId: string, groupIds: string[]): Promise<CheckinGroup[]> {
    if (groupIds.length === 0) return [];
    const rows = (await this.getDb().selectFrom("groups")
      .select(["id", "name", "capacity", "guestCapacity", "checkinClosed", "volunteerRatio", "minVolunteers"])
      .where("churchId", "=", churchId)
      .where("id", "in", groupIds)
      .execute()) as CheckinGroupRow[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      capacity: r.capacity ?? undefined,
      guestCapacity: r.guestCapacity ?? undefined,
      checkinClosed: r.checkinClosed === 1 || r.checkinClosed === true,
      volunteerRatio: r.volunteerRatio ?? undefined,
      minVolunteers: r.minVolunteers ?? undefined
    }));
  }

  public async loadHouseholdAdults(churchId: string, personIds: string[]): Promise<HouseholdAdult[]> {
    if (personIds.length === 0) return [];
    const seeds = (await this.getDb().selectFrom("people")
      .select("householdId")
      .where("churchId", "=", churchId)
      .where("removed", "=", 0)
      .where("id", "in", personIds)
      .execute()) as { householdId: string }[];
    const householdIds = [...new Set(seeds.map((p) => p.householdId).filter((id) => !!id))];
    if (householdIds.length === 0) return [];
    const rows = (await this.getDb().selectFrom("people")
      .select(["id", "displayName", "mobilePhone", "smsOptedOut"])
      .where("churchId", "=", churchId)
      .where("removed", "=", 0)
      .where("householdId", "in", householdIds)
      .where((eb) => eb.or([eb("householdRole", "is", null), eb("householdRole", "!=", "Child")]))
      .execute()) as HouseholdAdultRow[];
    return rows.map((r) => ({
      personId: r.id,
      name: r.displayName || "",
      mobilePhone: r.mobilePhone || "",
      smsOptedOut: r.smsOptedOut === true || r.smsOptedOut === 1
    }));
  }

  // Removed people are included: a child still checked in keeps the household's restrictions.
  public async loadNotAuthorizedPickups(churchId: string, personIds: string[]): Promise<{ name: string; personId?: string }[]> {
    if (personIds.length === 0) return [];
    const people = (await this.getDb().selectFrom("people")
      .select("householdId")
      .where("churchId", "=", churchId)
      .where("id", "in", personIds)
      .execute()) as { householdId: string }[];
    const householdIds = [...new Set(people.map((p) => p.householdId).filter((id) => !!id))];
    if (householdIds.length === 0) return [];
    const rows = (await this.getDb().selectFrom("householdPickupPeople")
      .select(["name", "personId"])
      .where("churchId", "=", churchId)
      .where("householdId", "in", householdIds)
      .where("status", "=", "notAuthorized")
      .execute()) as { name: string; personId?: string | null }[];
    return rows.map((r) => ({ name: r.name || "", personId: r.personId || undefined }));
  }

  public async loadActFor(churchId: string, personId: string): Promise<ActForPerson[]> {
    return HouseholdActorHelper.loadActFor(churchId, personId);
  }

  public async loadParents(churchId: string, personIds: string[]): Promise<ChildParent[]> {
    return HouseholdActorHelper.loadParents(churchId, personIds);
  }

  public async loadHouseholdHead(churchId: string, personId: string): Promise<HouseholdHead | null> {
    const seed = (await this.getDb().selectFrom("people")
      .select("householdId")
      .where("churchId", "=", churchId)
      .where("removed", "=", 0)
      .where("id", "=", personId)
      .executeTakeFirst()) as { householdId?: string } | undefined;
    if (!seed?.householdId) return null;
    const row = (await this.getDb().selectFrom("people")
      .select(["id", "displayName", "email", "mobilePhone", "smsOptedOut"])
      .where("churchId", "=", churchId)
      .where("removed", "=", 0)
      .where("householdId", "=", seed.householdId)
      .where("householdRole", "=", "Head")
      .where("id", "!=", personId)
      .orderBy("id")
      .executeTakeFirst()) as (HouseholdAdultRow & { email?: string }) | undefined;
    if (!row) return null;
    return {
      personId: row.id,
      name: row.displayName || "",
      email: row.email || "",
      mobilePhone: row.mobilePhone || "",
      smsOptedOut: row.smsOptedOut === true || row.smsOptedOut === 1
    };
  }

  public async setPersonField(churchId: string, personId: string, field: string, value: string): Promise<void> {
    if (field.startsWith(MembershipModuleGatewayDb.CUSTOM_FIELD_PREFIX)) return this.setCustomPersonField(churchId, personId, field, value);
    if (!MembershipModuleGatewayDb.ALLOWED_FIELDS.has(field)) throw new Error(`Invalid person field: ${field}`);
    await this.getDb().updateTable("people")
      .set({ [field]: value })
      .where("churchId", "=", churchId)
      .where("id", "=", personId)
      .execute();
  }

  public async personFieldWriteBlocked(au: AuthenticatedUser, fields: string[]): Promise<400 | 403 | null> {
    const prefix = MembershipModuleGatewayDb.CUSTOM_FIELD_PREFIX;
    const ids = [...new Set((fields || []).filter((f) => typeof f === "string" && f.startsWith(prefix)).map((f) => f.substring(prefix.length)))];
    if (ids.length === 0) return null;
    if (ids.some((id) => !id)) return 400;
    const repos = await this.repos();
    const found = repos.customField.convertAllToModel(await repos.customField.loadByIds(au.churchId, ids));
    if (ids.some((id) => !found.some((f) => f.id === id && f.entityType === "person"))) return 400;
    return found.every((f) => CustomFieldPermissionHelper.canEditField(au, f)) ? null : 403;
  }

  public async keepMemberCustomChanges<T extends { key: string; value?: unknown }>(churchId: string, rows: T[]): Promise<(T & { value: string })[]> {
    const repos = await this.repos();
    const fields = repos.customField.convertAllToModel(await repos.customField.loadByChurch(churchId, "person"));
    const editable = new Map(fields.filter((f) => CustomFieldHelper.memberAppMode(f) === "edit").map((f) => [f.keyName, f]));
    return rows
      .filter((r) => editable.has(r.key) && !CustomFieldHelper.validateValue(editable.get(r.key), r.value))
      .map((r) => ({ ...r, value: CustomFieldHelper.valueToText(r.value) ?? "" }));
  }

  private async setCustomPersonField(churchId: string, personId: string, field: string, value: string): Promise<void> {
    const repos = await this.repos();
    const fieldId = field.substring(MembershipModuleGatewayDb.CUSTOM_FIELD_PREFIX.length);
    const personField = fieldId ? await repos.personField.load(churchId, fieldId) : null;
    if (!personField) throw new Error(`Invalid person field: ${field}`);
    // The built-in update only ever touches this church's people; a value row must not be created for anyone else.
    const person = await this.getDb().selectFrom("people").select("id")
      .where("churchId", "=", churchId)
      .where("id", "=", personId)
      .executeTakeFirst();
    if (!person) return;
    await repos.personFieldValue.upsert(churchId, personId, fieldId, value);
  }

  public async anonymizePerson(churchId: string, personId: string): Promise<void> {
    const repos = await this.repos();
    const userChurch = await repos.userChurch.loadByPersonId(personId, churchId);
    const userId = userChurch?.userId || null;
    const person = await repos.person.load(churchId, personId);
    await GdprErasureHelper.anonymize(churchId, personId, userId, repos);
    await WebhookDispatcher.emit(churchId, "person.destroyed", { id: personId, churchId, email: person?.email });
  }
}

let _instance: MembershipModuleGateway;
export const getMembershipModuleGateway = (): MembershipModuleGateway => (_instance ??= new MembershipModuleGatewayDb());
