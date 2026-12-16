import { injectable } from "inversify";
import { sql } from "kysely";
import { DateHelper, UniqueIdHelper } from "@churchapps/apihelper";
import { randomUUID } from "node:crypto";
import { demoStore } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { productionDirectorySqliteEnabled } from "../../../shared/infrastructure/demo/productionChurchStorage.js";
import { Task } from "../models/index.js";
import { getDb, withDoingConnection } from "../db/index.js";
import { mysqlValue } from "./sqlValues.js";

@injectable()
export class TaskRepo {
  public async save(model: Task) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(task: Task): Promise<Task> {
    task.id = task.id || UniqueIdHelper.shortId();
    const taskNumber = await this.loadNextTaskNumber(task.churchId || ""); // NOTE - This is problematic if saving multiple records asyncronously.  Be sure to await each call

    await getDb().insertInto("tasks").values({
      id: task.id,
      churchId: task.churchId,
      taskNumber: taskNumber,
      taskType: task.taskType,
      dateCreated: sql<Date>`now()`,
      dateClosed: task.dateClosed ? mysqlValue<Date>(DateHelper.toMysqlDate(task.dateClosed)) : task.dateClosed,
      associatedWithType: task.associatedWithType,
      associatedWithId: task.associatedWithId,
      associatedWithLabel: task.associatedWithLabel,
      createdByType: task.createdByType,
      createdById: task.createdById,
      createdByLabel: task.createdByLabel,
      assignedToType: task.assignedToType,
      assignedToId: task.assignedToId,
      assignedToLabel: task.assignedToLabel,
      title: task.title,
      status: task.status,
      automationId: task.automationId,
      triggerId: task.triggerId,
      conversationId: task.conversationId,
      data: task.data,
      workflowId: task.workflowId,
      stepId: task.stepId,
      dueDate: task.dueDate ? mysqlValue<Date>(DateHelper.toMysqlDate(task.dueDate)) : task.dueDate,
      snoozedUntil: task.snoozedUntil ? mysqlValue<Date>(DateHelper.toMysqlDate(task.snoozedUntil)) : task.snoozedUntil,
      sort: task.sort,
      assignmentId: task.assignmentId,
      followupKey: task.followupKey,
      pinnedAssignment: task.pinnedAssignment ?? false
    }).execute();
    return task;
  }

  private async update(task: Task): Promise<Task> {
    // dateCreated is immutable; don't overwrite on update (client may send ISO string, MySQL DATETIME rejects it).
    let query = getDb().updateTable("tasks").set({
      taskType: task.taskType,
      dateClosed: task.dateClosed ? mysqlValue<Date>(DateHelper.toMysqlDate(task.dateClosed)) : task.dateClosed,
      associatedWithType: task.associatedWithType,
      associatedWithId: task.associatedWithId,
      associatedWithLabel: task.associatedWithLabel,
      createdByType: task.createdByType,
      createdById: task.createdById,
      createdByLabel: task.createdByLabel,
      assignedToType: task.assignedToType,
      assignedToId: task.assignedToId,
      assignedToLabel: task.assignedToLabel,
      title: task.title,
      status: task.status,
      automationId: task.automationId,
      triggerId: task.triggerId,
      conversationId: task.conversationId,
      data: task.data,
      workflowId: task.workflowId,
      stepId: task.stepId,
      dueDate: task.dueDate ? mysqlValue<Date>(DateHelper.toMysqlDate(task.dueDate)) : task.dueDate,
      snoozedUntil: task.snoozedUntil ? mysqlValue<Date>(DateHelper.toMysqlDate(task.snoozedUntil)) : task.snoozedUntil,
      sort: task.sort,
      assignmentId: task.assignmentId,
      followupKey: task.followupKey,
      pinnedAssignment: task.pinnedAssignment ?? false
    }).where("id", "=", task.id).where("churchId", "=", task.churchId);
    if (task.assignmentId && task.status === "Open") query = query.where("status", "=", "Open");
    await query.execute();
    return task;
  }

  // Keep checkpoints in autocommit while the action calls other modules and providers.
  public async withAssignmentLock<T>(churchId: string, assignmentId: string, action: () => Promise<T>): Promise<T | null> {
    const key = `confirmation:${churchId}:${assignmentId}`;
    if (productionDirectorySqliteEnabled()) {
      const directory = demoStore().directory("doing");
      const owner = randomUUID();
      // The lease outlasts the maximum Lambda duration so another invocation
      // can recover after termination without taking over an active action.
      const { numAffectedRows } = await sql`
        insert into assignmentLocks (lockKey, owner, expiresAt)
        values (${key}, ${owner}, unixepoch() + 930)
        on conflict(lockKey) do update set owner=excluded.owner, expiresAt=excluded.expiresAt
        where assignmentLocks.expiresAt <= unixepoch()
      `.execute(directory);
      if (numAffectedRows !== 1n) return null;
      try {
        return await action();
      } finally {
        await sql`delete from assignmentLocks where lockKey=${key} and owner=${owner}`.execute(directory);
      }
    }
    return getDb().connection().execute(async (db) => {
      const lock = await sql<{ acquired: number }>`select get_lock(${key}, 0) as acquired`.execute(db);
      if (Number(lock.rows[0]?.acquired) !== 1) return null;
      try { return await withDoingConnection(db, action); } finally { await sql`select release_lock(${key})`.execute(db); }
    });
  }

  public async loadByFollowupKey(churchId: string, followupKey: string) {
    return (await getDb().selectFrom("tasks").selectAll().where("churchId", "=", churchId)
      .where("followupKey", "=", followupKey).executeTakeFirst()) ?? null;
  }

  public async loadForAssignment(churchId: string, assignmentId: string) {
    return getDb().selectFrom("tasks").selectAll().where("churchId", "=", churchId)
      .where("assignmentId", "=", assignmentId).where("status", "=", "Open").execute();
  }

  public async loadOpenAssignmentCards(churchId?: string) {
    let query = getDb().selectFrom("tasks").selectAll().where("assignmentId", "is not", null)
      .where("workflowId", "is not", null).where("status", "=", "Open");
    if (churchId) query = query.where("churchId", "=", churchId);
    return query.execute();
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("tasks").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("tasks").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string) {
    return getDb().selectFrom("tasks").selectAll().where("churchId", "=", churchId).execute();
  }

  public async loadTimeline(churchId: string, personId: string, taskIds: string[]) {
    const query = getDb().selectFrom("tasks")
      .selectAll()
      .select(sql`'task'`.as("postType"))
      .select("id as postId")
      .where("churchId", "=", churchId)
      .where((eb) => {
        const openCondition = eb.and([
          eb("status", "=", "Open"),
          eb.or([
            eb.and([eb("associatedWithType", "=", "person"), eb("associatedWithId", "=", personId)]),
            eb.and([eb("createdByType", "=", "person"), eb("createdById", "=", personId)]),
            eb.and([eb("assignedToType", "=", "person"), eb("assignedToId", "=", personId)])
          ])
        ]);
        if (taskIds.length > 0) {
          return eb.or([openCondition, eb("id", "in", taskIds)]);
        }
        return openCondition;
      });

    return query.execute();
  }

  // since: start of the rule's current period; null means any prior card from this trigger dedups.
  public async loadByTriggerIdContent(churchId: string, triggerId: string, since: Date | null, associatedWithType: string, associatedWithIds: string[]) {
    if (associatedWithIds.length === 0) return [];
    let query = getDb().selectFrom("tasks").selectAll()
      .where("churchId", "=", churchId)
      .where("triggerId", "=", triggerId)
      .where("associatedWithType", "=", associatedWithType)
      .where("associatedWithId", "in", associatedWithIds);
    if (since) query = query.where("dateCreated", ">=", since);
    return query.orderBy("taskNumber").execute();
  }

  public async loadBySubjectInWorkflow(churchId: string, workflowId: string, associatedWithType: string, associatedWithId: string) {
    return (await getDb().selectFrom("tasks").selectAll()
      .where("churchId", "=", churchId)
      .where("workflowId", "=", workflowId)
      .where("associatedWithType", "=", associatedWithType)
      .where("associatedWithId", "=", associatedWithId)
      .executeTakeFirst()) ?? null;
  }

  public async loadOpenBySubjectInWorkflow(churchId: string, workflowId: string, associatedWithType: string, associatedWithId: string) {
    return (await getDb().selectFrom("tasks").selectAll()
      .where("churchId", "=", churchId)
      .where("workflowId", "=", workflowId)
      .where("associatedWithType", "=", associatedWithType)
      .where("associatedWithId", "=", associatedWithId)
      .where("status", "<>", "Closed")
      .executeTakeFirst()) ?? null;
  }

  private async loadNextTaskNumber(churchId: string) {
    const result = (await getDb().selectFrom("tasks")
      .select(sql<number>`max(ifnull(taskNumber, 0)) + 1`.as("taskNumber"))
      .where("churchId", "=", churchId)
      .executeTakeFirst()) ?? null;
    return result?.taskNumber ?? 1;
  }

  public async loadForPerson(churchId: string, personId: string, status: string, groupIds: string[] = []) {
    return getDb().selectFrom("tasks").selectAll()
      .where("churchId", "=", churchId)
      .where("workflowId", "is", null)
      .where((eb) => {
        const matches = [
          eb.and([eb("assignedToType", "=", "person"), eb("assignedToId", "=", personId)]),
          eb.and([eb("createdByType", "=", "person"), eb("createdById", "=", personId)])
        ];
        if (groupIds.length > 0) matches.push(eb.and([eb("assignedToType", "=", "group"), eb("assignedToId", "in", groupIds)]));
        return eb.or(matches);
      })
      .where("status", "=", status)
      .orderBy("taskNumber")
      .execute();
  }

  public async loadForGroups(churchId: string, groupIds: string[], status: string) {
    if (groupIds.length === 0) return [];
    return getDb().selectFrom("tasks").selectAll()
      .where("churchId", "=", churchId)
      .where("workflowId", "is", null)
      .where((eb) =>
        eb.or([
          eb.and([eb("assignedToType", "=", "group"), eb("assignedToId", "in", groupIds)]),
          eb.and([eb("createdByType", "=", "group"), eb("createdById", "in", groupIds)])
        ]))
      .where("status", "=", status)
      .orderBy("taskNumber")
      .execute();
  }

  public async loadForDirectoryUpdate(churchId: string, personId: string) {
    return getDb().selectFrom("tasks").selectAll()
      .where("taskType", "=", "directoryUpdate")
      .where("status", "=", "Open")
      .where("churchId", "=", churchId)
      .where("associatedWithId", "=", personId)
      .execute();
  }

  // Every task about a person (open and closed, workflow cards included), newest first, for the person record.
  public async loadForAssociatedPerson(churchId: string, personId: string) {
    return getDb().selectFrom("tasks").selectAll()
      .where("churchId", "=", churchId)
      .where("associatedWithType", "=", "person")
      .where("associatedWithId", "=", personId)
      .orderBy("dateCreated", "desc")
      .orderBy("taskNumber", "desc")
      .execute();
  }

  public async loadOpenByTaskType(churchId: string, taskType: string) {
    return getDb().selectFrom("tasks").selectAll()
      .where("churchId", "=", churchId)
      .where("taskType", "=", taskType)
      .where("status", "=", "Open")
      .execute();
  }

  public async loadForAccountDeletion(churchId: string, personId: string) {
    return getDb().selectFrom("tasks").selectAll()
      .where("taskType", "=", "accountDeletion")
      .where("status", "=", "Open")
      .where("churchId", "=", churchId)
      .where("associatedWithId", "=", personId)
      .execute();
  }

  public async loadOpenAccountDeletions() {
    return getDb().selectFrom("tasks").selectAll()
      .where("taskType", "=", "accountDeletion")
      .where("status", "=", "Open")
      .execute();
  }

  public async loadByWorkflow(churchId: string, workflowId: string, status = "Open") {
    return getDb().selectFrom("tasks").selectAll()
      .where("churchId", "=", churchId)
      .where("workflowId", "=", workflowId)
      .where("status", "=", status)
      .orderBy("sort")
      .orderBy("taskNumber")
      .execute();
  }

  public async loadCardsForPerson(churchId: string, personId: string, status = "Open") {
    return getDb().selectFrom("tasks").selectAll()
      .where("churchId", "=", churchId)
      .where("workflowId", "is not", null)
      .where("status", "=", status)
      .where((eb) =>
        eb.and([eb("assignedToType", "=", "person"), eb("assignedToId", "=", personId)]))
      .orderBy("dueDate")
      .execute();
  }

  public async loadMaxSortForStep(churchId: string, workflowId: string, stepId: string) {
    const result = (await getDb().selectFrom("tasks")
      .select(sql<number>`max(ifnull(sort, 0)) + 1`.as("sort"))
      .where("churchId", "=", churchId)
      .where("workflowId", "=", workflowId)
      .where("stepId", "=", stepId)
      .executeTakeFirst()) ?? null;
    return result?.sort ?? 1;
  }

  public async loadOverdueAllChurches() {
    return getDb().selectFrom("tasks").selectAll()
      .where("workflowId", "is not", null)
      .where("status", "=", "Open")
      .where("dueDate", "is not", null)
      .where("dueDate", "<", sql<Date>`now()`)
      .where((eb) => eb.or([eb("snoozedUntil", "is", null), eb("snoozedUntil", "<", sql<Date>`now()`)]))
      .execute();
  }

  public async loadSnoozedDueAllChurches() {
    return getDb().selectFrom("tasks").selectAll()
      .where("workflowId", "is not", null)
      .where("status", "=", "Open")
      .where("snoozedUntil", "is not", null)
      .where("snoozedUntil", "<=", sql<Date>`now()`)
      .execute();
  }

  public async countByStep(churchId: string, workflowId: string) {
    return getDb().selectFrom("tasks")
      .select("stepId")
      .select(sql`count(*)`.as("count"))
      .where("churchId", "=", churchId)
      .where("workflowId", "=", workflowId)
      .where("status", "=", "Open")
      .groupBy("stepId")
      .execute();
  }

  public async loadOverdue(churchId: string, workflowId: string) {
    return getDb().selectFrom("tasks").selectAll()
      .where("churchId", "=", churchId)
      .where("workflowId", "=", workflowId)
      .where("status", "=", "Open")
      .where("dueDate", "is not", null)
      .where("dueDate", "<", sql<Date>`now()`)
      .where((eb) => eb.or([eb("snoozedUntil", "is", null), eb("snoozedUntil", "<", sql<Date>`now()`)]))
      .orderBy("dueDate")
      .execute();
  }

  public async throughput(churchId: string, workflowId: string, since: Date) {
    return getDb().selectFrom("tasks")
      .select(sql`date(dateClosed)`.as("day"))
      .select(sql`count(*)`.as("count"))
      .where("churchId", "=", churchId)
      .where("workflowId", "=", workflowId)
      .where("status", "=", "Closed")
      .where("dateClosed", ">=", mysqlValue<Date>(DateHelper.toMysqlDate(since)))
      .groupBy(sql`date(dateClosed)`)
      .orderBy(sql`date(dateClosed)`)
      .execute();
  }
}
