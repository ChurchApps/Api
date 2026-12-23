import { sql, type ExpressionBuilder } from "kysely";
import { getDb } from "../db/index.js";
import type { MembershipDatabase } from "../db/DatabaseTypes.js";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { AuditLog } from "../models/index.js";
import { REDACTED, sanitizeAuditValue } from "../helpers/AuditRedaction.js";
import { DateHelper } from "../../../shared/helpers/DateHelper.js";

export interface AuditLogFilter {
  category?: string;
  module?: string;
  userId?: string;
  entityType?: string;
  entityId?: string;
  startDate?: Date;
  endDate?: Date;
  limit?: number;
  offset?: number;
}

// Rows written before 2026-12 can hold credentials that the audit log did not recognise. These account routes
// logged nothing else, so their details are dropped; the other routes only have the credential fields replaced.
const CREDENTIAL_ACTIONS = ["user_post:/updatePassword", "user_post:/mfa/enable", "user_post:/mfa/disable"];
const CREDENTIAL_ENTITIES = ["user", "texting", "storage", "gateway", "webhook", "contentproviderauth"];
const CREDENTIAL_FIELDS = [
  "currentPassword", "newPassword", "authGuid", "mfaToken", "mfaCode", "apiKey", "apiSecret", "webhookKey", "connectorConfig", "codeVerifier"
];
const SCRUB_BATCH = 200;
const SCRUB_MAX_BATCHES = 5;

const holdsCredentials = (eb: ExpressionBuilder<MembershipDatabase, "auditLogs">) => eb.and([
  eb("details", "is not", null),
  eb.or([
    eb("action", "in", CREDENTIAL_ACTIONS),
    eb.and([
      eb("entityType", "in", CREDENTIAL_ENTITIES),
      eb.or(CREDENTIAL_FIELDS.map((field) => eb.and([
        eb("details", "like", `%"${field}":"%`),
        eb("details", "not like", `%"${field}":"${REDACTED}"%`)
      ])))
    ])
  ])
]);

export class AuditLogRepo {
  public async save(model: AuditLog) {
    return model.id ? this.update(model) : this.create(model);
  }

  public async create(log: AuditLog): Promise<AuditLog> {
    log.id = UniqueIdHelper.shortId();
    await getDb().insertInto("auditLogs").values({
      id: log.id,
      churchId: log.churchId,
      userId: log.userId,
      category: log.category,
      action: log.action,
      entityType: log.entityType,
      entityId: log.entityId,
      details: log.details,
      ipAddress: log.ipAddress,
      module: log.module,
      batchId: log.batchId,
      // NOW(3): millisecond precision so the undo conflict guard can order sub-second edits.
      created: sql<Date>`NOW(3)`
    }).execute();
    return log;
  }

  private async update(log: AuditLog): Promise<AuditLog> {
    await getDb().updateTable("auditLogs").set({
      userId: log.userId,
      category: log.category,
      action: log.action,
      entityType: log.entityType,
      entityId: log.entityId,
      details: log.details,
      ipAddress: log.ipAddress,
      module: log.module,
      batchId: log.batchId
    }).where("id", "=", log.id).where("churchId", "=", log.churchId).execute();
    return log;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("auditLogs").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("auditLogs").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string) {
    return getDb().selectFrom("auditLogs").selectAll().where("churchId", "=", churchId).execute();
  }

  public async loadFiltered(churchId: string, filter: AuditLogFilter): Promise<AuditLog[]> {
    let query = getDb().selectFrom("auditLogs").selectAll().where("churchId", "=", churchId);

    if (filter.category) query = query.where("category", "=", filter.category);
    if (filter.module) query = query.where("module", "=", filter.module);
    if (filter.userId) query = query.where("userId", "=", filter.userId);
    if (filter.entityType) query = query.where("entityType", "=", filter.entityType);
    if (filter.entityId) query = query.where("entityId", "=", filter.entityId);
    if (filter.startDate) query = query.where("created", ">=", sql<Date>`${DateHelper.toMysqlDate(filter.startDate)}`);
    if (filter.endDate) query = query.where("created", "<=", sql<Date>`${DateHelper.toMysqlDate(filter.endDate)}`);

    const limit = Math.max(1, Math.min(filter.limit || 100, 1000));
    const offset = Math.max(0, filter.offset || 0);

    const results = await query.orderBy("created", "desc").limit(limit).offset(offset).execute();
    return results as AuditLog[];
  }

  public async loadForPerson(churchId: string, personId: string, limit: number = 100, offset: number = 0): Promise<AuditLog[]> {
    const safeLimit = Math.max(1, Math.min(limit, 1000));
    const safeOffset = Math.max(0, offset);
    return getDb().selectFrom("auditLogs as al").selectAll("al")
      .where("al.churchId", "=", churchId)
      .where((eb) => eb.or([
        eb("al.userId", "=", personId),
        eb.and([eb("al.entityType", "=", "person"), eb("al.entityId", "=", personId)])
      ]))
      .orderBy("al.created", "desc")
      .limit(safeLimit)
      .offset(safeOffset)
      .execute() as Promise<AuditLog[]>;
  }

  public async loadCount(churchId: string, filter: AuditLogFilter): Promise<number> {
    let query = getDb().selectFrom("auditLogs").select(sql<number>`COUNT(*)`.as("count")).where("churchId", "=", churchId);

    if (filter.category) query = query.where("category", "=", filter.category);
    if (filter.module) query = query.where("module", "=", filter.module);
    if (filter.userId) query = query.where("userId", "=", filter.userId);
    if (filter.entityType) query = query.where("entityType", "=", filter.entityType);
    if (filter.entityId) query = query.where("entityId", "=", filter.entityId);
    if (filter.startDate) query = query.where("created", ">=", sql<Date>`${DateHelper.toMysqlDate(filter.startDate)}`);
    if (filter.endDate) query = query.where("created", "<=", sql<Date>`${DateHelper.toMysqlDate(filter.endDate)}`);

    const row = await query.executeTakeFirst();
    return row?.count || 0;
  }

  public async loadForBatch(churchId: string, batchId: string): Promise<AuditLog[]> {
    return getDb().selectFrom("auditLogs").selectAll()
      .where("churchId", "=", churchId).where("batchId", "=", batchId)
      .orderBy("created", "asc").execute() as Promise<AuditLog[]>;
  }

  // Conflict guard for undo: any later audit entry for the same entity from outside this batch.
  public async hasLaterModification(churchId: string, module: string | undefined, entityType: string | undefined, entityId: string, after: Date, excludeBatchId: string): Promise<boolean> {
    let query = getDb().selectFrom("auditLogs").select("id")
      .where("churchId", "=", churchId)
      .where("entityType", "=", entityType)
      .where("entityId", "=", entityId)
      .where("created", ">", sql<Date>`${DateHelper.toMysqlDateMs(after) ?? after}`)
      .where((eb) => eb.or([eb("batchId", "is", null), eb("batchId", "<>", excludeBatchId)]));
    if (module) query = query.where("module", "=", module);
    const row = await query.limit(1).executeTakeFirst();
    return !!row;
  }

  public async deleteOld(days: number = 365): Promise<void> {
    await getDb().deleteFrom("auditLogs").where("created", "<", sql<Date>`DATE_SUB(NOW(), INTERVAL ${days} DAY)`).execute();
  }

  /** Whether deleteOld(days) or scrubCredentials has rows to clean. */
  public async hasRowsToClean(days: number): Promise<boolean> {
    return !!await getDb().selectFrom("auditLogs").select("id")
      .where((eb) => eb.or([eb("created", "<", sql<Date>`DATE_SUB(NOW(), INTERVAL ${days} DAY)`), holdsCredentials(eb)]))
      .limit(1).executeTakeFirst();
  }

  // Removes credentials from old rows and keeps who did what and when. A cleaned row no longer matches, so this can
  // run every night; what is over the limit waits for the next one. Drop it once those rows pass the 365-day retention.
  public async scrubCredentials(): Promise<number> {
    let scrubbed = 0;
    for (let batch = 0; batch < SCRUB_MAX_BATCHES; batch++) {
      const rows = await getDb().selectFrom("auditLogs").select(["id", "churchId", "action", "details"])
        .where((eb) => holdsCredentials(eb))
        .limit(SCRUB_BATCH).execute();
      for (const row of rows) {
        await getDb().updateTable("auditLogs").set({ details: AuditLogRepo.withoutCredentials(row.action, row.details) })
          .where("id", "=", row.id).where("churchId", "=", row.churchId).execute();
      }
      scrubbed += rows.length;
      if (rows.length < SCRUB_BATCH) break;
    }
    return scrubbed;
  }

  private static withoutCredentials(action: string, details: string): string | null {
    if (CREDENTIAL_ACTIONS.includes(action)) return null;
    try {
      return JSON.stringify(sanitizeAuditValue(JSON.parse(details)));
    } catch {
      return null;
    }
  }

  public convertToModel<T>(_churchId: string, data: T) { return data; }
  public convertAllToModel<T>(_churchId: string, data: T[]) { return data || []; }
}
