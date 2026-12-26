import { AuthenticatedUser } from "@churchapps/apihelper";
import { Permissions } from "../../../shared/helpers/index.js";
import { getMembershipModuleGateway } from "../../../shared/modules/index.js";
import { WorkflowStepAction } from "../models/index.js";

// Any one of these lets a person do by hand what the action does on every card that enters the step.
const REQUIRED: Record<string, { contentType: string; action: string }[]> = {
  sendEmail: [Permissions.groupMembers.edit],
  sendText: [Permissions.texting.send],
  addToGroup: [Permissions.groupMembers.edit],
  removeFromGroup: [Permissions.groupMembers.edit],
  recordAttendance: [Permissions.attendance.edit, Permissions.attendance.checkin],
  webhook: [Permissions.settings.edit]
};

// Workflow actions run without a signed-in user, so whoever writes one must be allowed to do the same thing themselves.
export class WorkflowActionAuth {
  /** The status to refuse with, or null when this person may write the action. */
  static async blocked(au: AuthenticatedUser, action: WorkflowStepAction, config: { channel?: string; field?: string }): Promise<number | null> {
    const type = action.actionType || "";
    if (type === "sendAssignmentRequest") return config.channel === "sms" && !au.checkAccess(Permissions.texting.send) ? 401 : null;
    if (type === "setField") return typeof config.field === "string" ? (await getMembershipModuleGateway().personFieldWriteBlocked(au, [config.field])) || null : null;
    const required = REQUIRED[type];
    return required && !required.some((p) => au.checkAccess(p)) ? 401 : null;
  }

  /** Copying a workflow writes all its actions again, so the copier needs the rights for each. */
  static async allAllowed(au: AuthenticatedUser, actions: WorkflowStepAction[]): Promise<boolean> {
    for (const action of actions) {
      let config = {};
      try { config = JSON.parse(action.config || "{}") || {}; } catch { /* an unreadable config does nothing when it runs */ }
      if (await this.blocked(au, action, config)) return false;
    }
    return true;
  }
}
