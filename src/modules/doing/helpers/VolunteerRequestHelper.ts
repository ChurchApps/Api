import { Assignment, Plan, Position } from "../models/index.js";
import { Repos } from "../repositories/index.js";
import { getMembershipModuleGateway } from "../../../shared/modules/index.js";
import { NotificationService } from "../../../shared/helpers/NotificationService.js";
import { InternalEventBus } from "../../../shared/events/InternalEventBus.js";
import { AppUrlHelper } from "../../../shared/helpers/AppUrlHelper.js";

const badRequest = (message: string) => Object.assign(new Error(message), { status: 400 });
const CONCURRENCY = 5;

/** People, by id: `failed` got no request, `unsaved` got one but could not be marked as notified. */
export interface VolunteerRequestResult { sent: number; failed: string[]; unsaved: string[] }

// Lets a plan editor ask the people on a plan to serve without any wider messaging permission: the recipients, the text
// and the link all come from the plan, never from the request.
export class VolunteerRequestHelper {
  public static async send(churchId: string, planId: string, senderPersonId: string, repos: Repos): Promise<VolunteerRequestResult | null> {
    const plan = await repos.plan.load(churchId, planId) as Plan;
    if (!plan) return null;
    if (plan.prepared) throw badRequest("Publish the plan before sending requests");
    if (plan.confirmationWorkflowId) throw badRequest("This plan sends its requests through its confirmation workflow");

    const positions = await repos.position.loadByPlanId(churchId, planId) as Position[];
    const people = [...new Set((await this.loadPending(churchId, planId, repos)).map((a) => a.personId))];
    const church = await getMembershipModuleGateway().loadChurch(churchId);
    const link = `${AppUrlHelper.b1AppUrl(church?.subDomain || "app")}/mobile/plans/${planId}`;
    const result: VolunteerRequestResult = { sent: 0, failed: [], unsaved: [] };

    const request = async (personId: string) => {
      // Read again under the lock, so two editors pressing Notify together send one request.
      const assignments = (await this.loadPending(churchId, planId, repos)).filter((a) => a.personId === personId);
      if (assignments.length === 0) return;
      const roles = [...new Set(assignments.map((a) => positions.find((p) => p.id === a.positionId)?.name).filter(Boolean))].join(", ");
      try {
        await NotificationService.createNotifications([personId], churchId, "assignment", planId, `Volunteer Requests: ${plan.name}${roles ? " - " + roles : ""}. Please log in and confirm.`, link, senderPersonId, { includeParents: true });
      } catch (e) {
        console.error("[VolunteerRequestHelper] request not sent", { churchId, planId, error: (e as Error)?.message });
        result.failed.push(personId);
        return;
      }
      result.sent++;
      try {
        await repos.assignment.markNotified(churchId, assignments.map((a) => a.id));
      } catch (e) {
        console.error("[VolunteerRequestHelper] request sent but not recorded", { churchId, planId, error: (e as Error)?.message });
        result.unsaved.push(personId);
        return;
      }
      for (const a of assignments) await InternalEventBus.publish(churchId, "assignment.updated", await repos.assignment.load(churchId, a.id));
    };

    for (let i = 0; i < people.length; i += CONCURRENCY) {
      await Promise.all(people.slice(i, i + CONCURRENCY).map((personId) => repos.task.withAssignmentLock(churchId, `${planId}:${personId}`, () => request(personId))));
    }
    return result;
  }

  private static async loadPending(churchId: string, planId: string, repos: Repos): Promise<Assignment[]> {
    const assignments = await repos.assignment.loadByPlanId(churchId, planId) as Assignment[];
    return assignments.filter((a) => a.personId && !a.notified && a.status !== "Declined");
  }
}
