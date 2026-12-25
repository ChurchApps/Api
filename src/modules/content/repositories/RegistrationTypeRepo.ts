import { UniqueIdHelper } from "@churchapps/apihelper";
import { sql } from "kysely";
import { typeUsage } from "./registrationUsage.js";
import { getDb } from "../db/index.js";
import { RegistrationType } from "../models/index.js";
import { injectable } from "inversify";
import type { WithUsage } from "./types.js";

@injectable()
export class RegistrationTypeRepo {
  public async save(model: RegistrationType) {
    const values = {
      name: model.name,
      description: model.description ?? null,
      price: model.price ?? null,
      depositAmount: model.depositAmount ?? null,
      capacity: model.capacity ?? null,
      minAgeYears: model.minAgeYears ?? null,
      maxAgeYears: model.maxAgeYears ?? null,
      formId: model.formId ?? null,
      sort: model.sort ?? null,
      active: model.active !== false
    };
    if (model.id) {
      await getDb().updateTable("registrationTypes").set(values).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    } else {
      model.id = UniqueIdHelper.shortId();
      await getDb().insertInto("registrationTypes").values({ id: model.id, churchId: model.churchId, eventId: model.eventId, ...values }).execute();
    }
    return model;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("registrationTypes").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string): Promise<RegistrationType | undefined> {
    return (await getDb().selectFrom("registrationTypes").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadForEvent(churchId: string, eventId: string): Promise<RegistrationType[]> {
    return getDb().selectFrom("registrationTypes").selectAll()
      .where("churchId", "=", churchId)
      .where("eventId", "=", eventId)
      .orderBy("sort").execute();
  }

  // Active types plus a derived `used` count (members of that type on active registrations).
  public async loadActiveWithUsage(churchId: string, eventId: string): Promise<WithUsage<RegistrationType>[]> {
    const result = await sql<WithUsage<RegistrationType>>`SELECT t.*, ${typeUsage(churchId, sql.ref<string>("t.id"))} AS used
      FROM registrationTypes t
      WHERE t.churchId=${churchId} AND t.eventId=${eventId} AND t.active=1
      ORDER BY t.sort`.execute(getDb());
    return result.rows;
  }

  public convertToModel(_churchId: string, data: RegistrationType) { return data; }
  public convertAllToModel(_churchId: string, data: RegistrationType[]) { return data || []; }
}
