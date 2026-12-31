import { controller, httpPost, httpGet, httpDelete, requestParam } from "inversify-express-utils";
import express from "express";
import { AuthenticatedUser } from "@churchapps/apihelper";
import { DoingBaseController } from "./DoingBaseController.js";
import { AssignmentWorkflowHelper } from "../helpers/AssignmentWorkflowHelper.js";
import { StepActionHelper } from "../helpers/StepActionHelper.js";
import { Task } from "../models/index.js";
import { WorkflowHelper, DirectoryUpdateHelper, AccountDeletionHelper, HouseholdEditHelper } from "../helpers/index.js";
import { Permissions, TaskAuth } from "../../../shared/helpers/index.js";
import { HouseholdAccess } from "../../../shared/helpers/HouseholdAccess.js";
import { InternalEventBus } from "../../../shared/events/InternalEventBus.js";
import { getMembershipModuleGateway, getMessagingModuleGateway } from "../../../shared/modules/index.js";

@controller("/doing/tasks")
export class TaskController extends DoingBaseController {
  protected override readonly requiresChurch = true;

  @httpGet("/timeline")
  public async getTimeline(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const taskIds = typeof req.query.taskIds === "string" ? req.query.taskIds.split(",") : req.query.taskIds ? [String(req.query.taskIds)] : [];
      const rows = (await this.repos.task.loadTimeline(au.churchId, au.personId, taskIds)) as Task[];
      return rows.filter((t) => this.canViewTask(au, t));
    });
  }

  @httpGet("/closed")
  public async getForPersonClosed(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      return await this.repos.task.loadForPerson(au.churchId, au.personId, "Closed");
    });
  }

  // Every open task in the church, whoever it is assigned to.
  @httpGet("/open")
  public async getOpen(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.tasks.view)) return this.json({}, 401);
      return await this.repos.task.loadOpen(au.churchId);
    });
  }

  @httpGet("/directoryUpdate/:personId")
  public async getPersonDirectoryUpdate(@requestParam("personId") personId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (personId !== au.personId && !au.checkAccess(Permissions.tasks.view)) return this.json({}, 401);
      return await this.repos.task.loadForDirectoryUpdate(au.churchId, personId);
    });
  }

  @httpGet("/board/:workflowId")
  public async getBoard(@requestParam("workflowId") workflowId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.tasks.view)) return this.json({}, 401);
      const [workflow, steps, cards, routes, actions] = await Promise.all([
        this.repos.workflow.load(au.churchId, workflowId),
        this.repos.workflowStep.loadForWorkflow(au.churchId, workflowId),
        this.repos.task.loadByWorkflow(au.churchId, workflowId, "Open"),
        this.repos.workflowStepRoute.loadForWorkflow(au.churchId, workflowId),
        this.repos.workflowStepAction.loadForWorkflow(au.churchId, workflowId)
      ]);
      return { workflow, steps, cards, routes, actions };
    });
  }

  @httpGet("/person/:personId")
  public async getForAssociatedPerson(@requestParam("personId") personId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.tasks.view)) return this.json({}, 401);
      return await this.repos.task.loadForAssociatedPerson(au.churchId, personId);
    });
  }

  @httpGet("/cards/my")
  public async getMyCards(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const personId = await HouseholdAccess.listPersonId(this.httpContext, au, req);
      if (personId === null) return this.json({}, 401);
      return await this.repos.task.loadCardsForPerson(au.churchId, personId, "Open");
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const task = (await this.repos.task.load(au.churchId, id)) as Task;
      if (task && !this.canViewTask(au, task)) return this.json({}, 401);
      return task;
    });
  }

  // Contact info for the person a card is about, scoped to anyone who can view the card (e.g. the assigned caller without People access).
  @httpGet("/:id/contact")
  public async getContact(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const task = (await this.repos.task.load(au.churchId, id)) as Task;
      if (!task) return {};
      if (!this.canViewTask(au, task)) return this.json({}, 401);
      if (task.associatedWithType !== "person" || !task.associatedWithId) return {};
      const person = await getMembershipModuleGateway().loadPerson(au.churchId, task.associatedWithId);
      if (!person) return {};
      return { personId: person.id, displayName: person.displayName, mobilePhone: person.mobilePhone, email: person.email };
    });
  }

  private canViewTask(au: AuthenticatedUser, task: Task): boolean {
    return TaskAuth.canViewTask(au, task);
  }

  @httpGet("/")
  public async getForPerson(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const personId = await HouseholdAccess.listPersonId(this.httpContext, au, req);
      if (personId === null) return this.json({}, 401);
      if (personId === au.personId) return await this.repos.task.loadForPerson(au.churchId, au.personId, "Open", au.groupIds ?? []);
      // A parent sees what their child was asked to do, not what the child asked of staff.
      const tasks = await this.repos.task.loadForPerson(au.churchId, personId, "Open", []) as Task[];
      return tasks.filter((t) => t.assignedToType === "person" && t.assignedToId === personId);
    });
  }

  @httpPost("/loadForGroups")
  public async loadForGroups(req: express.Request<{}, {}, { groupIds: string[]; status: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.tasks.view)) return this.json({}, 401);
      return await this.repos.task.loadForGroups(au.churchId, req.body.groupIds, req.body.status);
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, Task[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const type = req.query?.type;
      // Member directory updates and account deletion requests are self-service; staff task creation requires Edit.
      const selfService = type === "directoryUpdate" || type === AccountDeletionHelper.taskType;
      if (!selfService && !au.checkAccess(Permissions.tasks.edit)) return this.json({}, 401);
      if (selfService && (!au.churchId || !au.personId) && !au.checkAccess(Permissions.tasks.edit)) return this.json({}, 401);
      // Cards must use the card endpoints (which run routing + per-card permissions).
      if (req.body.some((task) => task.workflowId || task.stepId)) return this.json({ message: "Workflow cards must use the card endpoints" }, 400);
      if (type === AccountDeletionHelper.taskType) {
        // One request per person: re-submitting just returns the open one.
        const existing = await this.repos.task.loadForAccountDeletion(au.churchId, au.personId);
        if (existing.length > 0) return existing;
        const task = req.body[0] || {};
        const prepared = await AccountDeletionHelper.prepareRequest(au, task);
        if (prepared.error) return this.json({ message: prepared.error }, 400);
        const saved = await this.repos.task.save(task);
        await AccountDeletionHelper.notifyReviewers(saved);
        await InternalEventBus.publish(au.churchId, "task.updated", saved);
        return [saved];
      }
      const result: Task[] = [];
      const memberDirectoryUpdate = type === "directoryUpdate" && !au.checkAccess(Permissions.tasks.edit);
      if (memberDirectoryUpdate && req.body.some((task) => task.id)) return this.json({}, 401);
      // A member's request about someone else is a household edit: checked and shaped before anything is saved.
      const householdEdits = new Set<Task>();
      if (memberDirectoryUpdate) {
        for (const task of req.body) {
          if (!task.associatedWithId || task.associatedWithId === au.personId) continue;
          const prepared = await HouseholdEditHelper.prepareRequest(au, task);
          if (prepared.status) return this.json(prepared.error ? { message: prepared.error } : {}, prepared.status);
          householdEdits.add(task);
        }
      }
      // One email to the reviewers per save, and none while the member already has a request waiting for them.
      let notifyDirectoryReviewers = type === "directoryUpdate" && !(memberDirectoryUpdate && (await this.repos.task.loadForDirectoryUpdate(au.churchId, au.personId)).length > 0);
      for (const task of req.body) {
        if (memberDirectoryUpdate && !householdEdits.has(task)) {
          task.status = "Open";
          task.associatedWithType = "person";
          task.associatedWithId = au.personId;
          task.createdByType = "person";
          task.createdById = au.personId;
        }
        let existing: Task | null = null;
        if (task.id) {
          existing = await this.repos.task.load(au.churchId, task.id) as Task;
          if (existing?.taskType === AccountDeletionHelper.taskType && existing.status !== "Closed" && task.status === "Closed") {
            return this.json({ message: "Account deletion requests must be decided from the review action" }, 400);
          }
        }
        // Approving a deletion request erases its person, so only that person or a domain admin can file one, and nobody can repoint it.
        if (task.taskType === AccountDeletionHelper.taskType && existing?.taskType !== AccountDeletionHelper.taskType && !au.checkAccess(Permissions.domain.admin)) {
          return this.json({ message: "Account deletion requests can only be filed by the member or a domain admin" }, 400);
        }
        if (existing?.taskType === AccountDeletionHelper.taskType) {
          task.taskType = existing.taskType;
          task.associatedWithType = existing.associatedWithType;
          task.associatedWithId = existing.associatedWithId;
          task.associatedWithLabel = existing.associatedWithLabel;
        }
        if (task.id) {
          const linked = existing;
          if (linked?.assignmentId) {
            if (linked.workflowId) return this.json({ message: "Workflow cards must use the card endpoints" }, 400);
            const saved = await this.repos.task.withAssignmentLock(au.churchId, linked.assignmentId, async () => {
              const card = await this.repos.task.loadByFollowupKey(au.churchId, linked.assignmentId) as Task;
              if (card && await AssignmentWorkflowHelper.stopIfResolved(card, this.repos)) return this.repos.task.load(au.churchId, linked.id);
              if (task.status && task.status !== linked.status) StepActionHelper.appendHistory(linked, `Human follow-up marked ${task.status}`);
              // Keep request identity/history server-owned while allowing the normal task editor.
              return this.repos.task.save({
                ...linked,
                title: task.title ?? linked.title,
                status: task.status ?? linked.status,
                assignedToType: task.assignedToType ?? linked.assignedToType,
                assignedToId: task.assignedToId ?? linked.assignedToId,
                assignedToLabel: task.assignedToLabel ?? linked.assignedToLabel,
                dateClosed: TaskController.closedDate(task.status ?? linked.status, linked, task.dateClosed)
              });
            });
            if (saved) {
              await InternalEventBus.publish(au.churchId, "task.updated", saved);
              result.push(saved);
            }
            continue;
          }
        }
        if (task.assignmentId || task.followupKey) return this.json({ message: "Serving confirmation links are managed by the workflow" }, 400);
        task.churchId = au.churchId;
        if (type === "directoryUpdate") await DirectoryUpdateHelper.handleDirectoryUpdate(au.churchId, task);
        if (existing && task.assignedToId !== undefined && task.assignedToId !== existing.assignedToId) {
          task.data = task.data ?? existing.data;
          StepActionHelper.appendHistory(task, `Reassigned from ${existing.assignedToLabel || "unassigned"} to ${task.assignedToLabel || "unassigned"}`);
        }
        if (existing && task.status) task.dateClosed = TaskController.closedDate(task.status, existing, task.dateClosed);
        const isNew = !task.id;
        const saved = await this.repos.task.save(task);
        if (notifyDirectoryReviewers && isNew && saved.status === "Open") {
          notifyDirectoryReviewers = false;
          await DirectoryUpdateHelper.notifyReviewers(saved);
        }
        await InternalEventBus.publish(au.churchId, "task.updated", saved);
        result.push(saved);
      }
      return result;
    });
  }

  // Reopening clears the close date (null, so the update writes NULL); closing stamps it once and later edits keep it.
  private static closedDate(status: string, existing: Task, requested?: Date): Date | null {
    if (status !== "Closed") return null;
    if (existing.status === "Closed" && existing.dateClosed) return existing.dateClosed;
    return requested ?? new Date();
  }

  // Hard delete of a plain task; workflow cards use /:id/remove and account deletion requests are decided, not deleted.
  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.tasks.edit)) return this.json({}, 401);
      const task = (await this.repos.task.load(au.churchId, id)) as Task;
      if (!task) return this.json({}, 404);
      if (task.taskType === AccountDeletionHelper.taskType) return this.json({ message: "Account deletion requests must be decided from the review action" }, 400);
      if (task.workflowId) return this.json({ message: "Workflow cards must use the card endpoints" }, 400);
      await this.repos.task.delete(au.churchId, id);
      return {};
    });
  }

  @httpPost("/addToWorkflow")
  public async addToWorkflow(req: express.Request<{}, {}, { workflowId: string; stepId?: string; associatedWith: { type?: string; id?: string; label?: string } }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.tasks.edit)) return this.json({}, 401);
      const { workflowId, stepId, associatedWith } = req.body;
      return await WorkflowHelper.addToWorkflow(au.churchId, workflowId, associatedWith || {}, this.actor(au), undefined, this.repos, stepId);
    });
  }

  @httpPost("/bulkAddToWorkflow")
  public async bulkAddToWorkflow(req: express.Request<{}, {}, { workflowId: string; stepId?: string; people?: { id: string; label?: string }[]; listId?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.tasks.edit)) return this.json({}, 401);
      const { workflowId, stepId, people } = req.body;
      const targets = (people || []).map((p) => ({ type: "person", id: p.id, label: p.label }));
      return await WorkflowHelper.addPeopleToWorkflow(au.churchId, workflowId, targets, this.actor(au), undefined, this.repos, stepId);
    });
  }

  private actor(au: { personId?: string; firstName?: string; lastName?: string }) {
    return { type: "person", id: au.personId, label: au.firstName ? au.firstName + " " + au.lastName : "" };
  }

  // Bulk routes are declared before /:id/* so "bulk" isn't captured as an id.

  // authz-exempt: gated by bulkApply → canEditCard(au, task) per card (tasks.edit or assignee)
  @httpPost("/bulk/moveStep")
  public async bulkMoveStep(req: express.Request<{}, {}, { ids: string[]; stepId: string }>, res: express.Response): Promise<unknown> {
    return this.bulkApply(req, res, async (task) => ((await this.stepInCardWorkflow(task, req.body.stepId)) ? WorkflowHelper.moveToStep(task, req.body.stepId, this.repos, true) : null));
  }

  // authz-exempt: gated by bulkApply → canEditCard(au, task) per card (tasks.edit or assignee)
  @httpPost("/bulk/complete")
  public async bulkComplete(req: express.Request<{}, {}, { ids: string[] }>, res: express.Response): Promise<unknown> {
    return this.bulkApply(req, res, async (task) => WorkflowHelper.complete(task, this.repos));
  }

  // authz-exempt: gated by bulkApply → canEditCard(au, task) per card (tasks.edit or assignee)
  @httpPost("/bulk/reassign")
  public async bulkReassign(req: express.Request<{}, {}, { ids: string[]; assignedToType?: string; assignedToId?: string; assignedToLabel?: string }>, res: express.Response): Promise<unknown> {
    return this.bulkApply(req, res, async (task, au) =>
      WorkflowHelper.reassign(task, { type: req.body.assignedToType, id: req.body.assignedToId, label: req.body.assignedToLabel }, this.repos, au.personId));
  }

  // authz-exempt: gated by bulkApply → canEditCard(au, task) per card (tasks.edit or assignee)
  @httpPost("/bulk/snooze")
  public async bulkSnooze(req: express.Request<{}, {}, { ids: string[]; days?: number; until?: string }>, res: express.Response): Promise<unknown> {
    const until = TaskController.snoozeUntil(req.body);
    return this.bulkApply(req, res, async (task) => (until === null ? null : WorkflowHelper.snooze(task, until, this.repos)));
  }

  // Applies op to each editable card, reporting updated vs. skipped (missing/denied) ids.
  private async stepInCardWorkflow(task: Task, stepId: string): Promise<boolean> {
    if (!stepId || !task.workflowId) return false;
    const step = await this.repos.workflowStep.load(task.churchId, stepId);
    return !!step && step.workflowId === task.workflowId;
  }

  private async bulkApply(req: express.Request<{}, {}, { ids: string[] }>, res: express.Response, op: (task: Task, au: AuthenticatedUser) => Promise<Task | null>): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const ids = req.body.ids || [];
      const tasks = (await Promise.all(ids.map((id) => this.repos.task.load(au.churchId, id)))) as (Task | null)[];
      const updated: string[] = [];
      const skipped: string[] = [];
      for (let i = 0; i < tasks.length; i++) {
        const task = tasks[i];
        if (!task || !this.canEditCard(au, task)) {
          skipped.push(ids[i]);
          continue;
        }
        if ((await this.assignmentOperation(task, (t) => op(t, au))) === null) {
          skipped.push(ids[i]);
          continue;
        }
        updated.push(ids[i]);
      }
      return { updated, skipped };
    });
  }

  private async assignmentOperation<T>(task: Task, op: (task: Task) => Promise<T>): Promise<T | Task | null> {
    if (!task.assignmentId) return op(task);
    return this.repos.task.withAssignmentLock(task.churchId, task.assignmentId, async () => {
      const current = await this.repos.task.load(task.churchId, task.id) as Task;
      if (!current || await AssignmentWorkflowHelper.stopIfResolved(current, this.repos)) return current;
      return op(current);
    });
  }

  // Single-card analogue of bulkApply: load, enforce per-card edit permission, run op.
  private async withCard(req: express.Request, res: express.Response, id: string, op: (task: Task, au: AuthenticatedUser) => Promise<unknown>, parentsToo = false): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const task = (await this.repos.task.load(au.churchId, id)) as Task;
      if (!task) return this.json({}, 404);
      if (!this.canEditCard(au, task) && !(parentsToo && task.assignedToType === "person" && await HouseholdAccess.canActFor(this.httpContext, au, task.assignedToId))) return this.json({}, 401);
      return await this.assignmentOperation(task, (t) => op(t, au));
    });
  }

  // Staff decide a member's account-deletion request (approve = GDPR anonymize, reject requires a reason).
  @httpPost("/:id/accountDeletionDecision")
  public async accountDeletionDecision(@requestParam("id") id: string, req: express.Request<{}, {}, { outcome?: string; reason?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.edit)) return this.json({}, 401);
      const task = (await this.repos.task.load(au.churchId, id)) as Task;
      if (!task || task.taskType !== AccountDeletionHelper.taskType) return this.json({}, 404);
      if (task.status !== "Open") return this.json({ message: "Request is already closed" }, 400);
      const result = await AccountDeletionHelper.completeDecision(task, req.body || {}, this.repos);
      if (result.error) return this.json({ message: result.error }, 400);
      await InternalEventBus.publish(au.churchId, "task.updated", result.task);
      return result.task;
    });
  }

  // authz-exempt: gated by withCard → canEditCard(au, task) (tasks.edit or assignee)
  @httpPost("/:id/moveStep")
  public async moveStep(@requestParam("id") id: string, req: express.Request<{}, {}, { stepId: string }>, res: express.Response): Promise<unknown> {
    // Manual placement: suppress onEnter routing so the card stays where it was dropped.
    return this.withCard(req, res, id, async (task) => {
      if (!(await this.stepInCardWorkflow(task, req.body.stepId))) return this.json({ message: "Step is not in this card's workflow" }, 400);
      return WorkflowHelper.moveToStep(task, req.body.stepId, this.repos, true);
    });
  }

  // authz-exempt: gated by withCard → canEditCard(au, task) (tasks.edit or assignee)
  @httpPost("/:id/skip")
  public async skip(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.withCard(req, res, id, (task) => WorkflowHelper.moveRelative(task, 1, this.repos));
  }

  // authz-exempt: gated by withCard → canEditCard(au, task) (tasks.edit or assignee)
  @httpPost("/:id/sendBack")
  public async sendBack(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.withCard(req, res, id, (task) => WorkflowHelper.moveRelative(task, -1, this.repos));
  }

  // authz-exempt: gated by withCard → canEditCard(au, task) (tasks.edit or assignee), or the assignee's parent
  @httpPost("/:id/complete")
  public async complete(@requestParam("id") id: string, req: express.Request<{}, {}, { routeId?: string }>, res: express.Response): Promise<unknown> {
    return this.withCard(req, res, id, (task) => WorkflowHelper.complete(task, this.repos, req.body?.routeId), true);
  }

  // authz-exempt: gated by withCard → canEditCard(au, task) (tasks.edit or assignee)
  @httpPost("/:id/remove")
  public async remove(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.withCard(req, res, id, (task) => WorkflowHelper.remove(task, this.repos));
  }

  // authz-exempt: gated by withCard → canEditCard(au, task) (tasks.edit or assignee)
  @httpPost("/:id/reassign")
  public async reassign(@requestParam("id") id: string, req: express.Request<{}, {}, { assignedToType?: string; assignedToId?: string; assignedToLabel?: string }>, res: express.Response): Promise<unknown> {
    return this.withCard(req, res, id, (task, au) => WorkflowHelper.reassign(task, { type: req.body.assignedToType, id: req.body.assignedToId, label: req.body.assignedToLabel }, this.repos, au.personId));
  }

  // authz-exempt: gated by withCard → canEditCard(au, task) (tasks.edit or assignee)
  @httpPost("/:id/pin")
  public async pin(@requestParam("id") id: string, req: express.Request<{}, {}, { pinned: boolean }>, res: express.Response): Promise<unknown> {
    return this.withCard(req, res, id, (task) => WorkflowHelper.setPinned(task, req.body.pinned !== false, this.repos));
  }

  // authz-exempt: gated by withCard → canEditCard(au, task) (tasks.edit or assignee)
  @httpPost("/:id/conversation")
  public async setConversation(@requestParam("id") id: string, req: express.Request<{}, {}, { conversationId: string }>, res: express.Response): Promise<unknown> {
    // First conversation wins so two editors never split a card's notes.
    return this.withCard(req, res, id, async (task) => {
      if (task.conversationId) return task;
      if (!req.body?.conversationId) return this.json({ message: "conversationId required" }, 400);
      // Only the task's own notes conversation ("workflowCard" for a card, "task" for a plain task); its notes are read and written under the task's rules.
      const conversation = await getMessagingModuleGateway().loadConversation(task.churchId, req.body.conversationId);
      const contentType = task.workflowId ? "workflowCard" : "task";
      if (conversation?.contentType !== contentType || conversation?.contentId !== task.id) return this.json({ message: "conversationId must be this task's notes" }, 400);
      task.conversationId = req.body.conversationId;
      const saved = await this.repos.task.save(task);
      await InternalEventBus.publish(task.churchId, "task.updated", saved);
      return saved;
    });
  }

  // authz-exempt: gated by withCard → canEditCard(au, task) (tasks.edit or assignee)
  @httpPost("/:id/snooze")
  public async snooze(@requestParam("id") id: string, req: express.Request<{}, {}, { days?: number; until?: string }>, res: express.Response): Promise<unknown> {
    const until = TaskController.snoozeUntil(req.body);
    return this.withCard(req, res, id, async (task) => (until === null ? this.json({ message: "Invalid snooze date" }, 400) : WorkflowHelper.snooze(task, until, this.repos)));
  }

  // A picked date wakes the card at that moment; otherwise snooze for a number of days.
  private static snoozeUntil(body: { days?: number; until?: string }): number | Date | null {
    if (!body?.until) return Number(body?.days) > 0 ? Number(body.days) : null;
    const until = new Date(body.until);
    return isNaN(until.getTime()) || until.getTime() <= Date.now() ? null : until;
  }

}
