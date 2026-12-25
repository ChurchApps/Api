import { UniqueIdHelper } from "@churchapps/apihelper";
import { sql } from "kysely";
import { typeUsage } from "./registrationUsage.js";
import { getDb } from "../db/index.js";
import { RegistrationMember } from "../models/index.js";
import { injectable } from "inversify";
import { hasAffectedRows } from "./hasAffectedRows.js";

@injectable()
export class RegistrationMemberRepo {
  public async save(model: RegistrationMember) {
    return model.id ? this.update(model) : this.create(model);
  }

  private toRow(model: RegistrationMember) {
    return {
      registrationId: model.registrationId,
      personId: model.personId,
      firstName: model.firstName,
      lastName: model.lastName,
      registrationTypeId: model.registrationTypeId || null
    };
  }

  private async create(model: RegistrationMember): Promise<RegistrationMember> {
    model.id = UniqueIdHelper.shortId();
    await getDb().insertInto("registrationMembers").values({ id: model.id, churchId: model.churchId, ...this.toRow(model) }).execute();
    return model;
  }

  private async update(model: RegistrationMember): Promise<RegistrationMember> {
    await getDb().updateTable("registrationMembers").set(this.toRow(model)).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    return model;
  }

  // Per-type capacity counted over registrationMembers joined to active registrations,
  // guarded atomically in a single INSERT...SELECT so concurrent inserts can't oversell.
  public async atomicInsertWithTypeCapacity(model: RegistrationMember, capacity: number | null): Promise<boolean> {
    const typeId = model.registrationTypeId || null;

    if (capacity == null || !typeId) {
      await this.create(model);
      return true;
    }

    if (!model.id) model.id = UniqueIdHelper.shortId();
    const result = await sql`INSERT INTO registrationMembers (id, churchId, registrationId, personId, firstName, lastName, registrationTypeId)
      SELECT ${model.id}, ${model.churchId}, ${model.registrationId}, ${model.personId || null}, ${model.firstName || null}, ${model.lastName || null}, ${typeId}
      FROM dual
      WHERE ${typeUsage(model.churchId, typeId)} < ${capacity}`.execute(getDb());
    return hasAffectedRows(result);
  }

  public async countActiveForType(churchId: string, typeId: string): Promise<number> {
    const result = await sql<{ cnt: number | string }>`SELECT ${typeUsage(churchId, typeId)} AS cnt`.execute(getDb());
    return Number(result.rows[0]?.cnt) || 0;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("registrationMembers").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string): Promise<RegistrationMember | undefined> {
    return (await getDb().selectFrom("registrationMembers").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string): Promise<RegistrationMember[]> {
    return getDb().selectFrom("registrationMembers").selectAll().where("churchId", "=", churchId).execute();
  }

  public async loadForRegistration(churchId: string, registrationId: string): Promise<RegistrationMember[]> {
    return getDb().selectFrom("registrationMembers").selectAll()
      .where("churchId", "=", churchId)
      .where("registrationId", "=", registrationId).execute();
  }

  public async loadForEvent(churchId: string, eventId: string): Promise<RegistrationMember[]> {
    return getDb().selectFrom("registrationMembers as rm")
      .innerJoin("registrations as r", "rm.registrationId", "r.id")
      .selectAll("rm")
      .where("r.churchId", "=", churchId)
      .where("r.eventId", "=", eventId)
      .execute();
  }

  public async deleteForRegistration(churchId: string, registrationId: string): Promise<void> {
    await getDb().deleteFrom("registrationMembers")
      .where("churchId", "=", churchId)
      .where("registrationId", "=", registrationId).execute();
  }

  public convertToModel(_churchId: string, data: RegistrationMember) { return data; }
  public convertAllToModel(_churchId: string, data: RegistrationMember[]) { return data || []; }
}
