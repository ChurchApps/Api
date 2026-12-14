import { injectable } from "inversify";
import { sql } from "kysely";
import { getDb } from "../db/index.js";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { Group } from "../models/index.js";
import { getAttendanceModuleGateway } from "../../../shared/modules/AttendanceModuleGateway.js";

/** groups row; memberCount comes from a COUNT subquery and checkinClosed may arrive as a tinyint. */
interface GroupRow extends Omit<Group, "labelArray" | "memberCount" | "checkinClosed"> {
  memberCount?: number | string | bigint;
  checkinClosed?: boolean | number;
  removed?: boolean;
}

@injectable()
export class GroupRepo {
  public async save(group: Group) {
    this.convertFromModel(group);
    return group.id ? this.update(group) : this.create(group);
  }

  private async create(group: Group): Promise<Group> {
    group.id = UniqueIdHelper.shortId();
    this.convertFromModel(group);
    await getDb().insertInto("groups").values({
      id: group.id,
      churchId: group.churchId,
      categoryName: group.categoryName,
      name: group.name,
      trackAttendance: group.trackAttendance,
      attendanceReminders: group.attendanceReminders,
      parentPickup: group.parentPickup,
      printNametag: group.printNametag,
      about: group.about,
      photoUrl: group.photoUrl,
      tags: group.tags,
      meetingTime: group.meetingTime,
      meetingLocation: group.meetingLocation,
      labels: group.labels,
      slug: group.slug,
      campusId: group.campusId,
      joinPolicy: group.joinPolicy ?? "open",
      discussionsEnabled: group.discussionsEnabled ?? true,
      announcementsEnabled: group.announcementsEnabled ?? true,
      archived: group.archived ?? false,
      publicRoster: group.publicRoster ?? false,
      confidential: group.confidential ?? false,
      minAgeMonths: group.minAgeMonths,
      maxAgeMonths: group.maxAgeMonths,
      minGrade: group.minGrade,
      maxGrade: group.maxGrade,
      capacity: group.capacity,
      guestCapacity: group.guestCapacity,
      checkinClosed: group.checkinClosed ?? false,
      volunteerRatio: group.volunteerRatio,
      minVolunteers: group.minVolunteers,
      importKey: group.importKey,
      removed: false
    }).execute();
    return group;
  }

  private async update(group: Group): Promise<Group> {
    this.convertFromModel(group);
    await getDb().updateTable("groups").set({
      categoryName: group.categoryName,
      name: group.name,
      trackAttendance: group.trackAttendance,
      attendanceReminders: group.attendanceReminders,
      parentPickup: group.parentPickup,
      printNametag: group.printNametag,
      about: group.about,
      photoUrl: group.photoUrl,
      tags: group.tags,
      meetingTime: group.meetingTime,
      meetingLocation: group.meetingLocation,
      labels: group.labels,
      slug: group.slug,
      campusId: group.campusId,
      joinPolicy: group.joinPolicy ?? "open",
      discussionsEnabled: group.discussionsEnabled ?? true,
      announcementsEnabled: group.announcementsEnabled ?? true,
      archived: group.archived ?? false,
      publicRoster: group.publicRoster ?? false,
      // Explicit false so un-setting confidential persists (Kysely drops undefined).
      confidential: group.confidential ?? false,
      minAgeMonths: group.minAgeMonths,
      maxAgeMonths: group.maxAgeMonths,
      minGrade: group.minGrade,
      maxGrade: group.maxGrade,
      // Explicit null so clearing a capacity/ratio persists (undefined is dropped from the UPDATE).
      capacity: group.capacity ?? null,
      guestCapacity: group.guestCapacity ?? null,
      checkinClosed: group.checkinClosed ?? false,
      volunteerRatio: group.volunteerRatio ?? null,
      minVolunteers: group.minVolunteers ?? null,
      importKey: group.importKey
    }).where("id", "=", group.id).where("churchId", "=", group.churchId).execute();
    return group;
  }

  public async delete(churchId: string, id: string) {
    await getDb().updateTable("groups").set({ removed: true }).where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async deleteByIds(churchId: string, ids: string[]) {
    if (!ids.length) return;
    await getDb().updateTable("groups").set({ removed: true }).where("id", "in", ids).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string) {
    // by-id loads must still return archived groups (admin detail page, delete, restore)
    return (await getDb().selectFrom("groups").selectAll().where("id", "=", id).where("churchId", "=", churchId).where("removed", "=", false)
      .executeTakeFirst()) ?? null;
  }

  public async loadPublicSlug(churchId: string, slug: string) {
    return (await getDb().selectFrom("groups").selectAll().where("churchId", "=", churchId).where("slug", "=", slug).where("removed", "=", false)
      .where((eb) => eb.or([eb("archived", "is", null), eb("archived", "=", false)]))
      .where((eb) => eb.or([eb("confidential", "is", null), eb("confidential", "=", false)]))
      .executeTakeFirst()) ?? null;
  }

  public async loadByTag(churchId: string, tag: string) {
    return getDb().selectFrom("groups as g")
      .selectAll("g")
      .select((eb) => eb.selectFrom("groupMembers as gm").whereRef("gm.groupId", "=", "g.id").select(eb.fn.countAll().as("count")).as("memberCount"))
      .where("g.churchId", "=", churchId)
      .where("g.removed", "=", false)
      .where((eb) => eb.or([eb("g.archived", "is", null), eb("g.archived", "=", false)]))
      .where("g.tags", "like", "%" + tag + "%")
      .orderBy("g.categoryName")
      .orderBy("g.name")
      .execute();
  }

  public async loadAll(churchId: string) {
    return getDb().selectFrom("groups as g")
      .selectAll("g")
      .select((eb) => eb.selectFrom("groupMembers as gm").whereRef("gm.groupId", "=", "g.id").select(eb.fn.countAll().as("count")).as("memberCount"))
      .where("g.churchId", "=", churchId)
      .where("g.removed", "=", false)
      .where((eb) => eb.or([eb("g.archived", "is", null), eb("g.archived", "=", false)]))
      .orderBy("g.categoryName")
      .orderBy("g.name")
      .execute();
  }

  public async loadArchived(churchId: string) {
    return getDb().selectFrom("groups as g")
      .selectAll("g")
      .select((eb) => eb.selectFrom("groupMembers as gm").whereRef("gm.groupId", "=", "g.id").select(eb.fn.countAll().as("count")).as("memberCount"))
      .where("g.churchId", "=", churchId)
      .where("g.removed", "=", false)
      .where("g.archived", "=", true)
      .orderBy("g.categoryName")
      .orderBy("g.name")
      .execute();
  }

  public async loadAllForPerson(personId: string) {
    return getDb().selectFrom("groupMembers as gm")
      .innerJoin("groups as g", "g.id", "gm.groupId")
      .selectAll("g")
      .distinct()
      .where("gm.personId", "=", personId)
      .where("g.removed", "=", false)
      .where((eb) => eb.or([eb("g.archived", "is", null), eb("g.archived", "=", false)]))
      .orderBy("g.name")
      .execute();
  }

  public async loadForPerson(personId: string) {
    return getDb().selectFrom("groupMembers as gm")
      .innerJoin("groups as g", "g.id", "gm.groupId")
      .selectAll("g")
      .distinct()
      .where("gm.personId", "=", personId)
      .where("g.removed", "=", false)
      .where((eb) => eb.or([eb("g.archived", "is", null), eb("g.archived", "=", false)]))
      .where("g.tags", "like", "%standard%")
      .orderBy("g.name")
      .execute();
  }

  // Cross-church: the midnight reminder timer sweeps every church in one pass.
  public async loadAttendanceReminderGroups() {
    return getDb().selectFrom("groups").selectAll()
      .where(sql.ref<number>("attendanceReminders"), "=", 1)
      .where("removed", "=", false)
      .where((eb) => eb.or([eb("archived", "is", null), eb("archived", "=", false)]))
      .execute();
  }

  public async loadByIds(churchId: string, ids: string[]) {
    if (!ids.length) return [];
    return getDb().selectFrom("groups").selectAll().where("churchId", "=", churchId).where("id", "in", ids)
      .orderBy("name").execute();
  }

  public async publicLabel(churchId: string, label: string) {
    return getDb().selectFrom("groups").selectAll()
      .where("churchId", "=", churchId)
      .where("labels", "like", "%" + label + "%")
      .where("removed", "=", false)
      .where((eb) => eb.or([eb("archived", "is", null), eb("archived", "=", false)]))
      .where((eb) => eb.or([eb("confidential", "is", null), eb("confidential", "=", false)]))
      .orderBy("name")
      .execute();
  }

  public async search(churchId: string, campusId: string, serviceId: string, serviceTimeId: string) {
    // Service times live in the attendance database, so resolve that filter there first.
    let groupIds: string[] | null = null;
    if (campusId !== "0" || serviceId !== "0" || serviceTimeId !== "0") {
      groupIds = await getAttendanceModuleGateway().loadGroupIdsForServiceTimes(churchId, campusId, serviceId, serviceTimeId);
      if (groupIds.length === 0) return [];
    }
    let query = getDb().selectFrom("groups")
      .select(["id", "categoryName", "name"])
      .where("churchId", "=", churchId)
      .where("removed", "=", false)
      .where((eb) => eb.or([eb("archived", "is", null), eb("archived", "=", false)]));
    if (groupIds) query = query.where("id", "in", groupIds);
    return query.orderBy("name").execute();
  }

  public convertFromModel(group: Group) {
    group.labels = null;
    if (group.labelArray?.length > 0) group.labels = group.labelArray.join(",");
  }

  public saveAll(models: Group[]) {
    const promises: Promise<Group>[] = [];
    models.forEach((model) => { promises.push(this.save(model)); });
    return Promise.all(promises);
  }

  public insert(model: Group): Promise<Group> {
    return this.create(model);
  }

  protected rowToModel(row: GroupRow): Group {
    const result: Group = {
      id: row.id,
      churchId: row.churchId,
      categoryName: row.categoryName,
      name: row.name,
      // The MySQL BIT(1) reader returns false for NULL. Preserve omitted fields in partial rows.
      trackAttendance: row.trackAttendance === null ? false : row.trackAttendance,
      attendanceReminders: row.attendanceReminders === null ? false : row.attendanceReminders,
      parentPickup: row.parentPickup === null ? false : row.parentPickup,
      printNametag: row.printNametag === null ? false : row.printNametag,
      memberCount: row.memberCount as number,
      about: row.about,
      photoUrl: row.photoUrl,
      tags: row.tags,
      meetingTime: row.meetingTime,
      meetingLocation: row.meetingLocation,
      labelArray: [],
      slug: row.slug,
      campusId: row.campusId,
      joinPolicy: (row.joinPolicy as Group["joinPolicy"]) ?? "open",
      discussionsEnabled: row.discussionsEnabled === undefined || row.discussionsEnabled === null ? true : !!row.discussionsEnabled,
      announcementsEnabled: row.announcementsEnabled === undefined || row.announcementsEnabled === null ? true : !!row.announcementsEnabled,
      archived: row.archived,
      publicRoster: row.publicRoster,
      confidential: row.confidential,
      minAgeMonths: row.minAgeMonths,
      maxAgeMonths: row.maxAgeMonths,
      minGrade: row.minGrade,
      maxGrade: row.maxGrade,
      capacity: row.capacity,
      guestCapacity: row.guestCapacity,
      checkinClosed: row.checkinClosed === 1 || row.checkinClosed === true,
      volunteerRatio: row.volunteerRatio,
      minVolunteers: row.minVolunteers
    };
    row.labels?.split(",").forEach((label: string) => result.labelArray.push(label.trim()));
    return result;
  }

  public convertToModel(_churchId: string, data: GroupRow) {
    if (!data) return null;
    return this.rowToModel(data);
  }

  public convertAllToModel(_churchId: string, data: GroupRow[]) {
    if (!Array.isArray(data)) return [];
    return data.map((d) => this.rowToModel(d));
  }
}
