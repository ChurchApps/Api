import { getMembershipModuleGateway } from "../../../shared/modules/index.js";
import { NotificationService } from "../../../shared/helpers/NotificationService.js";
import { Environment } from "../../../shared/helpers/Environment.js";
import { Event } from "../models/index.js";

// Tells the people who can approve an event request that a new one came in.
export class EventRequestNotifier {
  // Holders of the two permissions resolveEvent accepts (Content Edit, Calendars Admin),
  // never the requester. Falls back to Domain Admins when nobody else holds them.
  public static async loadApproverIds(churchId: string, requesterId: string): Promise<string[]> {
    const membership = getMembershipModuleGateway();
    const [contentEditors, calendarAdmins] = await Promise.all([
      membership.loadPersonIdsWithPermission(churchId, "Content", "Edit"),
      membership.loadPersonIdsWithPermission(churchId, "Calendars", "Admin")
    ]);
    const approverIds = unique([...contentEditors, ...calendarAdmins], requesterId);
    if (approverIds.length > 0) return approverIds;
    // Self-registered churches only get a "Domain Admins" role holding Domain/Admin.
    // That expands to every permission in-memory for checkAccess, but no literal
    // "Content"/"Edit" row is ever written, so the lookups above find nobody.
    return unique(await membership.loadPersonIdsWithPermission(churchId, "Domain", "Admin"), requesterId);
  }

  // Best effort: a failed notification must never fail the request itself.
  public static async notifyApprovers(churchId: string, requesterId: string, event: Event): Promise<void> {
    try {
      if (!event?.id) return;
      const approverIds = await EventRequestNotifier.loadApproverIds(churchId, requesterId);
      if (approverIds.length === 0) return;
      const people = await getMembershipModuleGateway().loadPeople(churchId, [requesterId]);
      const name = people.find((p) => p.id === requesterId)?.displayName || "Someone";
      const message = `${name} requested an event: "${event.title || "Untitled"}"`;
      const root = (Environment.b1AdminRoot || "https://admin.b1.church").replace(/\/$/, "");
      const link = `${root}/calendars/approvals?request=${event.id}`;
      await NotificationService.createNotifications(approverIds, churchId, "event", event.id, message, link, requesterId);
    } catch (e) {
      console.error("[EventRequestNotifier] Failed to notify approvers:", e);
    }
  }
}

function unique(ids: string[], excludeId: string) {
  return [...new Set(ids.filter((id) => id && id !== excludeId))];
}
