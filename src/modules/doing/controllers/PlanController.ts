import { matchOrderReferences } from "../helpers/OrderCopy.js";
import express from "express";
import { controller, httpDelete, httpGet, httpPost, requestParam } from "inversify-express-utils";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { AssignmentWorkflowHelper } from "../helpers/AssignmentWorkflowHelper.js";
import { VolunteerRequestHelper } from "../helpers/VolunteerRequestHelper.js";
import { AutofillContext, PlanHelper } from "../helpers/PlanHelper.js";
import { PlanCopyDateHelper } from "../helpers/PlanCopyDateHelper.js";
import { MatrixEmailHelper, OverviewEmailRow } from "../helpers/MatrixEmailHelper.js";
import { MatrixTextHelper } from "../helpers/MatrixTextHelper.js";
import { SignupDeadlineHelper } from "../helpers/SignupDeadlineHelper.js";
import { LessonTrimHelper } from "../helpers/LessonTrimHelper.js";
import { Assignment, BlockoutDate, Plan, PlanItem, PlanItemTime, Position, SchedulingPreference, Time } from "../models/index.js";
import { DoingBaseController } from "./DoingBaseController.js";
import { PlanAuth, Permissions } from "../../../shared/helpers/index.js";
import { getMembershipModuleGateway } from "../../../shared/modules/index.js";
import { InternalEventBus } from "../../../shared/events/InternalEventBus.js";

type PlanCopyBody = Plan & { copyMode?: string; copyServiceOrder?: boolean; targetPlanId?: string };

@controller("/doing/plans")
export class PlanController extends DoingBaseController {
  protected override readonly requiresChurch = true;

  @httpGet("/overview")
  public async getOverview(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const startDate = req.query.startDate as string;
      const endDate = req.query.endDate as string;
      const ministryId = req.query.ministryId as string | undefined;
      const planTypeId = req.query.planTypeId as string | undefined;
      if (!startDate || !endDate) return this.json({ error: "Missing required parameters: startDate, endDate" });
      return await this.repos.assignment.loadOverviewByDateRange(au.churchId, startDate, endDate, ministryId, planTypeId);
    });
  }

  @httpGet("/presenter")
  public async getForPresenter(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      return await this.repos.plan.load7Days(au.churchId);
    });
  }

  @httpGet("/ids")
  public async getByIds(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const idsString = typeof req.query.ids === "string" ? req.query.ids : req.query.ids ? String(req.query.ids) : "";
      if (!idsString) return this.json({ error: "Missing required parameter: ids" });
      const ids = idsString.split(",");
      return await this.repos.plan.loadByIds(au.churchId, ids);
    });
  }

  // Declared before "/:id" so the id route does not swallow it.
  @httpGet("/textRange")
  public async textRangePreview(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { startDate, endDate, ministryId, planTypeId } = req.query as Record<string, string | undefined>;
      if (!startDate || !endDate || !ministryId) return this.json({ error: "Missing required parameters: startDate, endDate, ministryId" }, 400);
      if (!au.checkAccess(Permissions.texting.send) || !await PlanAuth.canEditMinistry(au, ministryId)) return this.json({}, 401);
      const rows = (await this.repos.assignment.loadOverviewByDateRange(au.churchId, startDate, endDate, ministryId, planTypeId)) as OverviewEmailRow[];
      return await MatrixTextHelper.preview(au.churchId, rows);
    });
  }

  @httpGet("/confirmationWorkflows")
  public async confirmationWorkflows(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const ministryId = typeof req.query.ministryId === "string" ? req.query.ministryId : undefined;
      if (!await PlanAuth.canEditMinistry(au, ministryId)) return this.json({}, 401);
      return (await this.repos.workflow.loadAll(au.churchId)).filter((w) => w.active && w.workflowType === AssignmentWorkflowHelper.workflowType)
        .map((w) => ({ id: w.id, name: w.name }));
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      return await this.repos.plan.load(au.churchId, id);
    });
  }

  @httpGet("/")
  public async getForAll(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      return await this.repos.plan.loadAll(au.churchId);
    });
  }

  @httpGet("/types/:planTypeId")
  public async getByPlanTypeId(@requestParam("planTypeId") planTypeId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      return await this.repos.plan.loadByPlanTypeId(au.churchId, planTypeId);
    });
  }

  @httpGet("/public/current/:planTypeId")
  public async getCurrentByPlanType(@requestParam("planTypeId") planTypeId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      return await this.repos.plan.loadCurrentByPlanTypeId(planTypeId);
    });
  }

  @httpGet("/public/signup/:churchId")
  public async getSignupPlans(@requestParam("churchId") churchId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      let plans: Plan[] = (await this.repos.plan.loadSignupPlans(churchId)) as Plan[];
      if (plans.length === 0) return [];

      // Church setting: show only the next week of each plan type. Plans are already soonest-first.
      if (await getMembershipModuleGateway().loadSetting(churchId, "volunteerSignupNextOnly") === "true") {
        const seen = new Set<string>();
        plans = plans.filter(p => {
          const key = p.planTypeId || p.ministryId || p.id;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }

      const planIds = plans.map(p => p.id);
      const allPositions: Position[] = (await this.repos.position.loadByPlanIds(churchId, planIds)) as Position[];
      const allAssignments: Assignment[] = (await this.repos.assignment.loadByPlanIds(churchId, planIds)) as Assignment[];
      const allTimes: Time[] = (await this.repos.time.loadByPlanIds(churchId, planIds)) as Time[];
      const needsZone = plans.some(p => p.signupDeadlineHours && !allTimes.some(t => t.planId === p.id && t.startTime));
      const timeZone = needsZone ? await SignupDeadlineHelper.churchTimeZone(churchId) : undefined;

      return plans.map(plan => {
        const positions = allPositions
          .filter(p => p.planId === plan.id && p.allowSelfSignup)
          .map(p => {
            const filledCount = allAssignments.filter(a => a.positionId === p.id && (a.status === "Accepted" || a.status === "Unconfirmed")).length;
            return { ...p, filledCount };
          });
        const times = allTimes.filter(t => t.planId === plan.id);
        const deadline = plan.signupDeadlineHours ? SignupDeadlineHelper.compute(plan, times, timeZone) : null;
        return { plan: { ...plan, signupDeadline: deadline ? deadline.toISOString() : null }, positions, times };
      });
    });
  }

  // Names stay off the anonymous signup endpoint; only signed-in members of the church see them.
  @httpGet("/signup/:planId/volunteers")
  public async getSignupVolunteers(@requestParam("planId") planId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const plan = (await this.repos.plan.load(au.churchId, planId)) as Plan;
      if (!plan?.showVolunteerNames) return [];
      const positions = ((await this.repos.position.loadByPlanId(au.churchId, planId)) as Position[]).filter(p => p.allowSelfSignup);
      const assignments = ((await this.repos.assignment.loadByPlanId(au.churchId, planId)) as Assignment[])
        .filter(a => a.status === "Accepted" || a.status === "Unconfirmed");
      const personIds = [...new Set(assignments.filter(a => positions.some(p => p.id === a.positionId)).map(a => a.personId).filter(Boolean) as string[])];
      const people = personIds.length > 0 ? await getMembershipModuleGateway().loadPeople(au.churchId, personIds) : [];
      return positions.map(p => ({
        positionId: p.id,
        names: people.filter(person => assignments.some(a => a.positionId === p.id && a.personId === person.id)).map(person => person.displayName)
      }));
    });
  }

  // The Serving Teams roster. The directory-filtered people lookup hid assigned Guests from members
  // without View People; this returns only names and photos of people the plan's assignments already name.
  @httpGet("/:planId/people")
  public async getPlanPeople(@requestParam("planId") planId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const plan = (await this.repos.plan.load(au.churchId, planId)) as Plan;
      if (!plan) return [];
      const assignments = ((await this.repos.assignment.loadByPlanId(au.churchId, planId)) as Assignment[]).filter(a => a.status !== "Declined");
      const personIds = [...new Set(assignments.map(a => a.personId).filter(Boolean) as string[])];
      return personIds.length > 0 ? await getMembershipModuleGateway().loadPeople(au.churchId, personIds) : [];
    });
  }

  private async copyTimesAndPositions(churchId: string, sourcePlanId: string, targetPlan: Plan, oldPlan: Plan, copyAssignments: boolean): Promise<{ timeIdMap: Map<string, string>; positionIdMap: Map<string, string> }> {
    const times: Time[] = await this.repos.time.loadByPlanId(churchId, sourcePlanId) as Time[];
    const positions: Position[] = await this.repos.position.loadByPlanId(churchId, sourcePlanId) as Position[];
    const positionIdMap = new Map<string, string>();
    const timeIdMap = new Map<string, string>();
    const promises: Promise<unknown>[] = [];

    // Copy times and track old->new id mapping
    for (const time of times) {
      const oldTimeId = time.id;
      time.id = null;
      time.planId = targetPlan.id;
      time.startTime = PlanCopyDateHelper.shiftTime(time.startTime || new Date(), targetPlan.serviceDate || new Date(), oldPlan.serviceDate || new Date());
      time.endTime = PlanCopyDateHelper.shiftTime(time.endTime || new Date(), targetPlan.serviceDate || new Date(), oldPlan.serviceDate || new Date());
      const savedTime = await this.repos.time.save(time);
      if (oldTimeId) timeIdMap.set(oldTimeId, savedTime.id || "");
    }

    // Copy positions and track old->new id mapping
    for (const position of positions) {
      const oldPositionId = position.id;
      position.id = null;
      position.planId = targetPlan.id;
      const savedPosition = await this.repos.position.save(position);
      if (oldPositionId) positionIdMap.set(oldPositionId, savedPosition.id || "");
    }

    // Copy assignments if requested
    if (copyAssignments) {
      const assignments = await this.repos.assignment.loadByPlanId(churchId, sourcePlanId);
      for (const assignment of assignments) {
        // Someone who declined the old date leaves an opening on the new one.
        if (assignment.status === "Declined") continue;
        const newPositionId = positionIdMap.get(assignment.positionId || "");
        // A fresh request: the old plan's answer, notified date and auto-assign run stay behind.
        if (newPositionId) promises.push(this.repos.assignment.save({ churchId, positionId: newPositionId, personId: assignment.personId, status: "Unconfirmed" }));
      }
    }

    await Promise.all(promises);
    return { timeIdMap, positionIdMap };
  }

  private async copyServiceOrderItems(churchId: string, sourcePlanId: string, targetPlanId: string, positionIdMap: Map<string, string>): Promise<Map<string, string>> {
    const planItems: PlanItem[] = await this.repos.planItem.loadForPlan(churchId, sourcePlanId) as PlanItem[];
    const planItemIdMap = new Map<string, string>();

    // First pass: save items without parentId (top-level headers)
    for (const item of planItems.filter(pi => !pi.parentId)) {
      const oldId = item.id;
      item.id = undefined;
      item.planId = targetPlanId;
      item.positionId = positionIdMap.get(item.positionId || "");
      const savedItem = await this.repos.planItem.save(item);
      if (oldId) planItemIdMap.set(oldId, savedItem.id || "");
    }

    // Then children level by level, so a grandchild listed before its parent is still copied
    let pending = planItems.filter(pi => pi.parentId);
    while (pending.length > 0) {
      const ready = pending.filter(pi => planItemIdMap.has(pi.parentId || ""));
      if (ready.length === 0) break;
      for (const item of ready) {
        const oldId = item.id;
        item.id = undefined;
        item.planId = targetPlanId;
        item.parentId = planItemIdMap.get(item.parentId || "");
        item.positionId = positionIdMap.get(item.positionId || "");
        const savedItem = await this.repos.planItem.save(item);
        if (oldId) planItemIdMap.set(oldId, savedItem.id || "");
      }
      pending = pending.filter(pi => !ready.includes(pi));
    }

    return planItemIdMap;
  }

  private async copyPlanItemTimes(churchId: string, sourcePlanId: string, planItemIdMap: Map<string, string>, timeIdMap: Map<string, string>, positionIdMap: Map<string, string>): Promise<void> {
    if (planItemIdMap.size === 0 || timeIdMap.size === 0) return;
    const exclusions: PlanItemTime[] = await this.repos.planItemTime.loadByPlanId(churchId, sourcePlanId) as PlanItemTime[];
    const promises: Promise<unknown>[] = [];
    for (const ex of exclusions) {
      const newPlanItemId = planItemIdMap.get(ex.planItemId || "");
      const newTimeId = timeIdMap.get(ex.timeId || "");
      if (newPlanItemId && newTimeId) {
        promises.push(this.repos.planItemTime.save({
          churchId,
          planItemId: newPlanItemId,
          timeId: newTimeId,
          excluded: ex.excluded,
          positionId: ex.positionId ? positionIdMap.get(ex.positionId) : undefined
        }));
      }
    }
    await Promise.all(promises);
  }

  @httpPost("/autofill/:id")
  public async autofill(@requestParam("id") id: string, req: express.Request<{}, {}, { teams: { positionId: string; personIds: string[] }[] }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!await PlanAuth.canEditPlan(au, id)) return this.json({}, 401);
      const plan = (await this.repos.plan.load(au.churchId, id)) as Plan;
      const positions: Position[] = (await this.repos.position.loadByPlanId(au.churchId, id)) as Position[];
      const assignments = (await this.repos.assignment.loadByPlanId(au.churchId, id)) as Assignment[];
      const blockoutDates = (await this.repos.blockoutDate.loadUpcoming(au.churchId)) as BlockoutDate[];
      const lastServed = (await this.repos.assignment.loadLastServed(au.churchId)) as AutofillContext["lastServed"];
      const assignmentsOnSameDate = (await this.repos.assignment.loadByServiceDate(au.churchId, plan.serviceDate || new Date(), id)) as Assignment[];
      const times = (await this.repos.time.loadByPlanId(au.churchId, id)) as Time[];

      const teams = req.body.teams || [];
      const candidateIds = [...new Set(teams.flatMap((t) => t.personIds || []))];
      const preferences = (await this.repos.schedulingPreference.loadByPersonIds(au.churchId, candidateIds)) as SchedulingPreference[];
      const monthServeCounts = await this.repos.assignment.loadMonthServeCounts(au.churchId, plan.serviceDate || new Date());
      let householdPeople: { id: string; householdId: string }[] = [];
      try {
        householdPeople = await getMembershipModuleGateway().loadHouseholdPeople(au.churchId, candidateIds);
      } catch {
        householdPeople = [];
      }

      const runId = UniqueIdHelper.shortId();
      const created = await PlanHelper.autofill({ plan, positions, assignments, blockoutDates, teams, lastServed, assignmentsOnSameDate, preferences, monthServeCounts, householdPeople, times }, runId);

      return { plan, created: created.length, runId: created.length > 0 ? runId : null };
    });
  }

  @httpPost("/autofill/:id/undo")
  public async autofillUndo(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!await PlanAuth.canEditPlan(au, id)) return this.json({}, 401);
      const plan = (await this.repos.plan.load(au.churchId, id)) as Plan;
      if (!plan?.lastAutofillRunId) return { removed: 0 };
      const removed = await this.repos.assignment.deleteUnconfirmedByRunId(au.churchId, plan.lastAutofillRunId);
      await this.repos.plan.updateLastAutofillRunId(au.churchId, id, null);
      return { removed };
    });
  }

  @httpPost("/notifyRange")
  public async notifyRange(req: express.Request<{}, {}, { startDate?: string; endDate?: string; ministryId?: string; planTypeId?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { startDate, endDate, ministryId, planTypeId } = req.body || {};
      if (!startDate || !endDate) return this.json({ error: "Missing required parameters: startDate, endDate" }, 400);
      if (!ministryId) return this.json({ error: "ministryId is required" }, 400);
      if (!await PlanAuth.canEditMinistry(au, ministryId)) return this.json({}, 401);
      const rows = (await this.repos.assignment.loadOverviewByDateRange(au.churchId, startDate, endDate, ministryId, planTypeId)) as OverviewEmailRow[];
      return await MatrixEmailHelper.sendConsolidated(au.churchId, rows, ministryId);
    });
  }

  @httpPost("/textRange")
  public async textRange(req: express.Request<{}, {}, { startDate?: string; endDate?: string; ministryId?: string; planTypeId?: string; message?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { startDate, endDate, ministryId, planTypeId, message } = req.body || {};
      if (!startDate || !endDate || !ministryId) return this.json({ error: "Missing required parameters: startDate, endDate, ministryId" }, 400);
      if (!message?.trim()) return this.json({ error: "message is required" }, 400);
      if (!au.checkAccess(Permissions.texting.send) || !await PlanAuth.canEditMinistry(au, ministryId)) return this.json({}, 401);
      const rows = (await this.repos.assignment.loadOverviewByDateRange(au.churchId, startDate, endDate, ministryId, planTypeId)) as OverviewEmailRow[];
      return await MatrixTextHelper.send(au.churchId, rows, message.slice(0, 1600));
    });
  }

  @httpPost("/:id/issueRequests")
  public async issueRequests(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!await PlanAuth.canEditPlan(au, id)) return this.json({}, 401);
      return AssignmentWorkflowHelper.issuePlan(au.churchId, id, this.repos);
    });
  }

  // Asks everyone on the plan who has not been notified yet. Plans with a confirmation workflow use issueRequests.
  @httpPost("/:id/sendRequests")
  public async sendRequests(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!await PlanAuth.canEditPlan(au, id)) return this.json({}, 401);
      return (await VolunteerRequestHelper.send(au.churchId, id, au.personId, this.repos)) ?? this.json({}, 404);
    });
  }

  @httpPost("/copy/:id")
  public async copy(@requestParam("id") id: string, req: express.Request<{}, {}, PlanCopyBody>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!await PlanAuth.canEditMinistry(au, req.body.ministryId)) return this.json({}, 401);
      const copyMode = req.body.copyMode || "all"; // "none" | "positions" | "all"
      const copyServiceOrder = req.body.copyServiceOrder || false;
      const targetPlanId = req.body.targetPlanId;
      const oldPlan = (await this.repos.plan.load(au.churchId, id)) as Plan;
      if (!oldPlan) return this.json({}, 404);

      let plan: Plan;
      if (targetPlanId) {
        // Copy into an existing plan instead of creating a new one.
        const target = (await this.repos.plan.load(au.churchId, targetPlanId)) as Plan;
        if (!target) return this.json({}, 404);
        if (!await PlanAuth.canEditPlan(au, targetPlanId)) return this.json({}, 401);
        plan = target;
      } else {
        const p: PlanCopyBody = { ...req.body };
        delete p.id;
        delete p.copyMode;
        delete p.copyServiceOrder;
        delete p.targetPlanId;
        delete p.lessonTrimWarning;
        p.churchId = au.churchId;
        p.serviceDate = new Date(req.body.serviceDate || new Date());
        p.notes ??= oldPlan.notes;
        if (!("signupDeadlineHours" in req.body)) p.signupDeadlineHours = oldPlan.signupDeadlineHours;
        p.showVolunteerNames ??= oldPlan.showVolunteerNames;
        p.autoReplaceOnDecline ??= oldPlan.autoReplaceOnDecline;
        if (p.confirmationWorkflowId === undefined) p.confirmationWorkflowId = oldPlan.confirmationWorkflowId;
        if (p.confirmationWorkflowId) await AssignmentWorkflowHelper.validateWorkflow(au.churchId, p.confirmationWorkflowId, this.repos);
        plan = await this.repos.plan.save(p);
      }

      let timeIdMap = new Map<string, string>();
      let positionIdMap = new Map<string, string>();
      let planItemIdMap = new Map<string, string>();

      if (copyMode !== "none") {
        ({ timeIdMap, positionIdMap } = await this.copyTimesAndPositions(au.churchId, id, plan, oldPlan, copyMode === "all"));
      }

      if (copyServiceOrder && targetPlanId && copyMode === "none") {
        const [sourcePositions, targetPositions, sourceTimes, targetTimes] = await Promise.all([
          this.repos.position.loadByPlanId(au.churchId, id),
          this.repos.position.loadByPlanId(au.churchId, targetPlanId),
          this.repos.time.loadByPlanId(au.churchId, id),
          this.repos.time.loadByPlanId(au.churchId, targetPlanId)
        ]);
        positionIdMap = matchOrderReferences(sourcePositions, targetPositions, p => p.name?.trim() ? JSON.stringify([p.categoryName?.trim() || "", p.name.trim()]) : "");
        timeIdMap = matchOrderReferences(sourceTimes, targetTimes, t => t.displayName?.trim() ? JSON.stringify([t.serviceTimeType || "service", t.displayName.trim()]) : "");
      }
      if (copyServiceOrder) {
        planItemIdMap = await this.copyServiceOrderItems(au.churchId, id, plan.id!, positionIdMap);
      }

      // A lesson scheduled by copying the previous plan gets the plan type's saved lesson trim.
      if (!targetPlanId && !copyServiceOrder) {
        const trimmed = await LessonTrimHelper.apply(this.repos, au.churchId, plan);
        if (trimmed) plan.lessonTrimWarning = trimmed.warning;
      }

      if (timeIdMap.size > 0 && planItemIdMap.size > 0) {
        // The new plan is already saved; failing here would 500 and invite a duplicate on retry.
        try {
          await this.copyPlanItemTimes(au.churchId, id, planItemIdMap, timeIdMap, positionIdMap);
        } catch (e) {
          console.error("Failed to copy plan item exclusions for plan " + plan.id, e);
        }
      }

      return plan;
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, Plan[] | Plan>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      // Handle both single plan object and array of plans
      const plans = Array.isArray(req.body) ? req.body : [req.body];

      const previousPaths = new Map<Plan, string | null>();
      for (const plan of plans) {
        const existing: Plan | null = plan.id ? await this.repos.plan.load(au.churchId, plan.id) : null;
        previousPaths.set(plan, existing ? existing.providerPlanId || null : undefined);
        if (existing && !await PlanAuth.canEditMinistry(au, existing.ministryId)) return this.json({}, 401);
        if (plan.confirmationWorkflowId && plan.confirmationWorkflowId !== existing?.confirmationWorkflowId) await AssignmentWorkflowHelper.validateWorkflow(au.churchId, plan.confirmationWorkflowId, this.repos);
        if ((plan.ministryId || !existing) && !await PlanAuth.canEditMinistry(au, plan.ministryId)) return this.json({}, 401);
      }

      const promises: Promise<Plan>[] = [];
      plans.forEach((plan) => {
        plan.churchId = au.churchId;
        if (plan.serviceDate) {
          plan.serviceDate = new Date(plan.serviceDate);
        }
        // Sync reminder occurrences (planType-scoped serving reminders) without waiting for midnight.
        promises.push(this.repos.plan.save(plan).then(async (saved) => {
          await InternalEventBus.publish(au.churchId, "plan.updated", saved);
          await this.applyLessonTrim(au.churchId, saved, previousPaths.get(plan));
          return saved;
        }));
      });
      const result = await Promise.all(promises);

      // Return single object if input was single object, array if input was array
      return Array.isArray(req.body) ? result : result[0];
    });
  }

  // New lesson-linked plans get the plan type's saved trim. A changed lesson link re-trims only when nothing was added by hand
  // and every lesson row still points at the old lesson. previousPath undefined = the plan is new.
  private async applyLessonTrim(churchId: string, plan: Plan, previousPath: string | null | undefined) {
    if (!plan.providerPlanId || previousPath === plan.providerPlanId) return;
    let force = false;
    if (previousPath !== undefined) {
      const rows = (await this.repos.planItem.loadForPlan(churchId, plan.id!)) as PlanItem[];
      const handAdded = rows.some((r) => !r.providerId && r.itemType !== "header");
      if (handAdded || rows.some((r) => r.providerId && r.providerPath === plan.providerPlanId)) return;
      force = rows.length > 0;
    }
    const full = (await this.repos.plan.load(churchId, plan.id!)) as Plan;
    const trimmed = full ? await LessonTrimHelper.apply(this.repos, churchId, full, { force }) : null;
    if (trimmed) plan.lessonTrimWarning = trimmed.warning;
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!await PlanAuth.canEditPlan(au, id)) return this.json({}, 401);
      await this.repos.planItemTime.deleteByPlanId(au.churchId, id);
      await this.repos.time.deleteByPlanId(au.churchId, id);
      await this.repos.assignment.deleteByPlanId(au.churchId, id);
      await this.repos.position.deleteByPlanId(au.churchId, id);
      await this.repos.planItem.deleteByPlanId(au.churchId, id);
      await this.repos.plan.delete(au.churchId, id);
      await InternalEventBus.publish(au.churchId, "plan.destroyed", { id });
      return {};
    });
  }
}
