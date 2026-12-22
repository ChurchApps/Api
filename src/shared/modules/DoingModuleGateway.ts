import { acceptedVolunteers } from "../../modules/doing/repositories/EngagementRepo.js";
import { RepoManager } from "../infrastructure/RepoManager.js";
import type { Repos as DoingRepos } from "../../modules/doing/repositories/index.js";
import type { DoingDatabase } from "../../modules/doing/db/DatabaseTypes.js";
import type { Assignment, BlockoutDate, Position, Task } from "../../modules/doing/models/index.js";
import type { PersonMerge, PersonMergeCounts } from "../infrastructure/PersonReferenceMover.js";

// Gateway: the only seam through which other modules read doing data.
export interface DoingModuleGateway {
  acceptedVolunteers: typeof acceptedVolunteers;
  loadAssignmentsByPerson(churchId: string, personId: string): Promise<Assignment[]>;
  // Tasks the person is assigned or created, any status.
  loadTasksByPerson(churchId: string, personId: string): Promise<Task[]>;
  // Single card, for gating card notes in messaging.
  loadTask(churchId: string, taskId: string): Promise<Task | null>;
  loadBlockoutDatesByPerson(churchId: string, personId: string): Promise<BlockoutDate[]>;
  loadUnconfirmedAssignments(): Promise<Assignment[]>;
  loadPosition(churchId: string, positionId: string): Promise<Position | null>;
  loadPlan(churchId: string, planId: string): Promise<{ ministryId?: string } | null>;
  loadPlanType(churchId: string, planTypeId: string): Promise<{ ministryId?: string } | null>;
  // List-condition provider: people scheduled to serve in the window (any plan).
  loadServingPersonIds(churchId: string, startDate?: Date, endDate?: Date): Promise<string[]>;
  addPersonToWorkflow(churchId: string, workflowId: string, personId: string, personLabel?: string): Promise<void>;
  // Rich serving-reminder email bodies per person (positions, notes, Accept/Decline
  // token buttons) for the messaging reminder engine's immediate-email path.
  buildPlanReminderEmails(churchId: string, planId: string, personIds: string[], customMessage?: string): Promise<Record<string, { subject: string; html: string }>>;
  // Leader gap alert: a plan's unfilled positions and unconfirmed people, as text and per-leader email.
  loadPlanGapSummary(churchId: string, planId: string, planName: string): Promise<string | null>;
  buildPlanGapEmails(churchId: string, planId: string, personIds: string[]): Promise<Record<string, { subject: string; html: string }>>;
  // Command palette catalog: names only.
  loadPalette(churchId: string): Promise<{ id: string; name: string }[]>;
  // Person merge: repoints every doing row from the removed person to the kept one. Runs in the merge's transaction.
  mergePerson(merge: PersonMerge): Promise<PersonMergeCounts>;
}

class DoingModuleGatewayDb implements DoingModuleGateway {
  public acceptedVolunteers = acceptedVolunteers;
  private async repos() {
    return RepoManager.getRepos<DoingRepos>("doing");
  }

  public async loadAssignmentsByPerson(churchId: string, personId: string) {
    return (await this.repos()).assignment.loadByByPersonId(churchId, personId);
  }

  public async loadTasksByPerson(churchId: string, personId: string) {
    // Lazy-load so importers of this gateway don't transitively pull Environment at module scope.
    const { KyselyPool } = await import("../infrastructure/KyselyPool.js");
    return KyselyPool.getDb<DoingDatabase>("doing").selectFrom("tasks").selectAll()
      .where("churchId", "=", churchId)
      .where((eb) => eb.or([eb("assignedToId", "=", personId), eb("createdById", "=", personId)]))
      .execute();
  }

  public async loadTask(churchId: string, taskId: string) {
    return (await (await this.repos()).task.load(churchId, taskId)) ?? null;
  }

  public async loadBlockoutDatesByPerson(churchId: string, personId: string) {
    return (await this.repos()).blockoutDate.loadForPerson(churchId, personId);
  }

  public async loadUnconfirmedAssignments() {
    return (await this.repos()).assignment.loadUnconfirmedByServiceDateRange();
  }

  public async loadPosition(churchId: string, positionId: string) {
    return (await (await this.repos()).position.load(churchId, positionId)) ?? null;
  }

  public async loadPlan(churchId: string, planId: string) {
    return (await (await this.repos()).plan.load(churchId, planId)) ?? null;
  }

  public async loadPlanType(churchId: string, planTypeId: string) {
    return (await (await this.repos()).planType.load(churchId, planTypeId)) ?? null;
  }

  public async loadServingPersonIds(churchId: string, startDate?: Date, endDate?: Date) {
    return (await this.repos()).assignment.loadPersonIdsByServiceDateRange(churchId, startDate, endDate);
  }

  public async addPersonToWorkflow(churchId: string, workflowId: string, personId: string, personLabel?: string) {
    const { WorkflowHelper } = await import("../../modules/doing/helpers/WorkflowHelper.js");
    await WorkflowHelper.addToWorkflow(churchId, workflowId, { type: "person", id: personId, label: personLabel }, { type: "system", label: "List" }, undefined, await this.repos());
  }

  public async buildPlanReminderEmails(churchId: string, planId: string, personIds: string[], customMessage?: string) {
    // Dynamic import keeps the doing email/token deps out of this module's load graph.
    const { PlanReminderEmailHelper } = await import("../../modules/doing/helpers/PlanReminderEmailHelper.js");
    return PlanReminderEmailHelper.build(churchId, planId, personIds, customMessage);
  }

  public async loadPlanGapSummary(churchId: string, planId: string, planName: string) {
    const { PlanGapHelper } = await import("../../modules/doing/helpers/PlanGapHelper.js");
    const gaps = await PlanGapHelper.load(churchId, planId, await this.repos());
    return PlanGapHelper.hasGaps(gaps) ? PlanGapHelper.summary(planName, gaps) : null;
  }

  public async buildPlanGapEmails(churchId: string, planId: string, personIds: string[]) {
    const { PlanGapHelper } = await import("../../modules/doing/helpers/PlanGapHelper.js");
    return PlanGapHelper.buildEmails(churchId, planId, personIds, await this.repos());
  }

  public async loadPalette(churchId: string) {
    const { KyselyPool } = await import("../infrastructure/KyselyPool.js");
    return KyselyPool.getDb<DoingDatabase>("doing").selectFrom("plans").select(["id", "name"])
      .where("churchId", "=", churchId)
      .orderBy("serviceDate", "desc")
      .execute();
  }

  public async mergePerson(merge: PersonMerge) {
    const { mergeDoingPerson } = await import("../../modules/doing/helpers/PersonMerge.js");
    return mergeDoingPerson(merge);
  }
}

let _instance: DoingModuleGateway;
export const getDoingModuleGateway = (): DoingModuleGateway => (_instance ??= new DoingModuleGatewayDb());
