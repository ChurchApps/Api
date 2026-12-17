import { injectable } from "inversify";
import { sql } from "kysely";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { LEADER_GAPS_MODE, ReminderDefinition } from "../models/ReminderDefinition.js";

// The unique scope key is (churchId, entityType, scopeId). Reserve a second
// type for plan leaders in storage only. Public requests must name a registered
// adapter, so even arbitrary scope IDs cannot alias this key.
const PLAN_LEADERS = "plan:leaderGaps";

function canonical(def: ReminderDefinition) {
  return def.entityType === PLAN_LEADERS ? { ...def, entityType: "plan" } : def;
}

@injectable()
export class ReminderDefinitionRepo {
  public async save(model: ReminderDefinition) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: ReminderDefinition): Promise<ReminderDefinition> {
    model.id = UniqueIdHelper.shortId();
    const planScope = model.entityType === "plan" && model.scopeId && !model.entityId;
    const leaders = planScope && model.recipientMode === LEADER_GAPS_MODE;
    const insert = (db: ReturnType<typeof getDb>) => db.insertInto("reminderDefinitions").values({
      id: model.id,
      churchId: model.churchId,
      entityType: leaders ? PLAN_LEADERS : model.entityType,
      entityId: model.entityId,
      scopeId: model.scopeId,
      category: model.category ?? "event_reminders",
      offsets: model.offsets ?? "1440",
      sendLocalTime: model.sendLocalTime ?? "09:00:00",
      timeZone: model.timeZone,
      message: model.message,
      channels: model.channels ?? "push,email,in_app",
      recipientMode: model.recipientMode ?? "auto",
      enabled: model.enabled ?? true,
      dateCreated: sql`NOW()`,
      dateModified: sql`NOW()`
    }).execute();
    if (planScope && !leaders) {
      // A pre-existing leader-only scope can still occupy the original plan
      // slot. Move just that row, preserving its ID and pending occurrences.
      await getDb().transaction().execute(async db => {
        await db.updateTable("reminderDefinitions").set({ entityType: PLAN_LEADERS })
          .where("churchId", "=", model.churchId).where("scopeId", "=", model.scopeId)
          .where("entityType", "=", "plan").where("entityId", "is", null)
          .where(sql<boolean>`recipientMode COLLATE BINARY = ${LEADER_GAPS_MODE}`).execute();
        await insert(db);
      });
    } else await insert(getDb());
    return model;
  }

  private async update(model: ReminderDefinition): Promise<ReminderDefinition> {
    await getDb().updateTable("reminderDefinitions").set({
      category: model.category,
      offsets: model.offsets,
      sendLocalTime: model.sendLocalTime,
      timeZone: model.timeZone,
      message: model.message,
      channels: model.channels,
      recipientMode: model.recipientMode,
      enabled: model.enabled,
      dateModified: sql`NOW()`
    }).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    return model;
  }

  public async load(churchId: string, id: string) {
    const def = await getDb().selectFrom("reminderDefinitions").selectAll()
      .where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst();
    return def ? canonical(def) : null;
  }

  public async loadForEntity(churchId: string, entityType: string, entityId: string) {
    return getDb().selectFrom("reminderDefinitions").selectAll()
      .where("churchId", "=", churchId).where("entityType", "=", entityType).where("entityId", "=", entityId)
      .execute();
  }

  // Scoped definitions (entityId null) for an inheritance scope — the ux_reminder_scope index.
  public async loadForScope(churchId: string, entityType: string, scopeId: string) {
    const types = entityType === "plan" ? ["plan", PLAN_LEADERS] : [entityType];
    const defs = await getDb().selectFrom("reminderDefinitions").selectAll()
      .where("churchId", "=", churchId).where("entityType", "in", types).where("scopeId", "=", scopeId)
      .execute();
    return defs.map(canonical);
  }

  // Global across churches — the expander cron iterates every enabled definition.
  public async loadAllEnabled() {
    const defs = await getDb().selectFrom("reminderDefinitions").selectAll().where("enabled", "=", true).execute();
    return defs.map(canonical);
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("reminderDefinitions").where("id", "=", id).where("churchId", "=", churchId).execute();
  }
}
