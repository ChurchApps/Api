import { injectable } from "inversify";
import { DateHelper, UniqueIdHelper } from "@churchapps/apihelper";
import { Time } from "../models/index.js";
import { getDb } from "../db/index.js";
import { mysqlValue } from "./sqlValues.js";

@injectable()
export class TimeRepo {
  public async save(model: Time) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: Time): Promise<Time> {
    model.id = UniqueIdHelper.shortId();
    const startTime = model.startTime ? mysqlValue<Date>(DateHelper.toMysqlDate(model.startTime)) : model.startTime;
    const endTime = model.endTime ? mysqlValue<Date>(DateHelper.toMysqlDate(model.endTime)) : model.endTime;
    await getDb().insertInto("times").values({ id: model.id, churchId: model.churchId, planId: model.planId, displayName: model.displayName, startTime, endTime, teams: model.teams, serviceTimeType: model.serviceTimeType ?? "service" }).execute();
    return model;
  }

  private async update(model: Time): Promise<Time> {
    const startTime = model.startTime ? mysqlValue<Date>(DateHelper.toMysqlDate(model.startTime)) : model.startTime;
    const endTime = model.endTime ? mysqlValue<Date>(DateHelper.toMysqlDate(model.endTime)) : model.endTime;
    await getDb().updateTable("times").set({ planId: model.planId, displayName: model.displayName, startTime, endTime, teams: model.teams, serviceTimeType: model.serviceTimeType ?? "service" }).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    return model;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("times").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("times").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string) {
    return getDb().selectFrom("times").selectAll().where("churchId", "=", churchId).execute();
  }

  // Times that overlap the range. A time saved without a start counts as already started, as the B1Admin conflict check reads it.
  public async loadOverlapping(churchId: string, start: Date, end: Date) {
    return getDb().selectFrom("times").selectAll().where("churchId", "=", churchId)
      .where("endTime", ">", mysqlValue<Date>(DateHelper.toMysqlDate(start)))
      .where((eb) => eb.or([eb("startTime", "is", null), eb("startTime", "<", mysqlValue<Date>(DateHelper.toMysqlDate(end)))]))
      .execute();
  }

  public async deleteByPlanId(churchId: string, planId: string) {
    await getDb().deleteFrom("times").where("churchId", "=", churchId).where("planId", "=", planId).execute();
  }

  public async loadByPlanId(churchId: string, planId: string) {
    return getDb().selectFrom("times").selectAll().where("churchId", "=", churchId).where("planId", "=", planId).execute();
  }

  public async loadByPlanIds(churchId: string, planIds: string[]) {
    if (planIds.length === 0) return [];
    return getDb().selectFrom("times").selectAll().where("churchId", "=", churchId).where("planId", "in", planIds).execute();
  }
}
