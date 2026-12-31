import { FileStorageHelper } from "@churchapps/apihelper";
import { RepoManager } from "../../../shared/infrastructure/index.js";
import { InternalEventBus } from "../../../shared/events/InternalEventBus.js";
import { Task } from "../models/index.js";
import { Repos } from "../repositories/index.js";
import { Environment } from "./Environment.js";
import { MAX_PHOTO_BYTES, PhotoDataUrl } from "../../../shared/helpers/PhotoDataUrl.js";
import { NotificationService } from "../../../shared/helpers/NotificationService.js";
import { Environment as SharedEnvironment } from "../../../shared/helpers/Environment.js";
import { getMembershipModuleGateway } from "../../../shared/modules/index.js";

// One requested change in a directoryUpdate task's data array.
interface DirectoryUpdateField {
  field?: string;
  label?: string;
  value?: unknown;
}

// A requested change to a custom field is named "custom.<field key>".
const CUSTOM_PREFIX = "custom.";

// Published with sso.photoSubmitted by the membership module.
interface PhotoSubmittedPayload {
  personId?: string;
  dataUrl?: string;
  assignedTo?: { type: string; id: string };
}

export class DirectoryUpdateHelper {
  private static async savePhoto(churchId: string, base64Str: string, personId: string): Promise<string> {
    const base64Parts = base64Str.split(",");
    const base64 = base64Parts.length > 1 ? base64Parts[1] : "";
    const photoUpdated = new Date();
    const key = "/" + churchId + "/membership/people/pending/" + personId + "-" + photoUpdated.getTime().toString() + ".png";
    await FileStorageHelper.store(key, "image/png", Buffer.from(base64, "base64"));
    return Environment.contentRoot + key + "?dt=" + photoUpdated.getTime().toString();
  }

  static maxPhotoBytes = MAX_PHOTO_BYTES;

  static isAcceptablePhoto(dataUrl: string): boolean {
    return PhotoDataUrl.isAcceptable(dataUrl);
  }

  // A family member the member asked to add can carry a photo; it waits in the pending folder like their own.
  private static async parkFamilyMemberPhoto(churchId: string, value: string, personId: string, index: number): Promise<string> {
    let member: { photo?: unknown } | null;
    try { member = JSON.parse(value); } catch { return value; }
    if (!member || typeof member !== "object" || typeof member.photo !== "string" || !member.photo.startsWith("data:")) return value;
    if (this.isAcceptablePhoto(member.photo)) member.photo = await this.savePhoto(churchId, member.photo, personId + "-family-" + index);
    else delete member.photo;
    return JSON.stringify(member);
  }

  // Custom field rows survive only on a member's own request, and only as the membership module allows. The rest are
  // dropped: a household edit or a hand-written request can't carry a field the church hasn't opened to members.
  private static async keepAllowedCustomRows(churchId: string, task: Task, rows: DirectoryUpdateField[]): Promise<DirectoryUpdateField[]> {
    const isCustom = (d: DirectoryUpdateField) => typeof d?.field === "string" && d.field.startsWith(CUSTOM_PREFIX);
    const custom = rows.flatMap((d, index) => (isCustom(d) ? [{ key: d.field.slice(CUSTOM_PREFIX.length), value: d.value, index }] : []));
    if (custom.length === 0) return rows;
    const own = !!task.associatedWithId && task.associatedWithId === task.createdById;
    const allowed = own ? await getMembershipModuleGateway().keepMemberCustomChanges(churchId, custom) : [];
    const values = new Map(allowed.map((r) => [r.index, r.value]));
    return rows.flatMap((d, index) => (!isCustom(d) ? [d] : values.has(index) ? [{ ...d, value: values.get(index) }] : []));
  }

  // Rewrites any inline photo data URL in an Open directoryUpdate task to a stored file URL, and drops custom
  // field changes the member isn't allowed to ask for.
  public static async handleDirectoryUpdate(churchId: string, task: Task): Promise<void> {
    if (task.status === "Open") {
      const data = task.data
        ? (() => {
          try {
            return JSON.parse(task.data);
          } catch {
            return [];
          }
        })()
        : [];
      const kept: DirectoryUpdateField[] = [];
      for (const d of await this.keepAllowedCustomRows(churchId, task, Array.isArray(data) ? data : [])) {
        if (d?.field === "photo" && typeof d.value === "string" && d.value.startsWith("data:")) {
          if (!this.isAcceptablePhoto(d.value)) continue;
          d.value = await this.savePhoto(churchId, d.value, task.associatedWithId);
        }
        if (d?.field === "familyMember" && typeof d.value === "string") d.value = await this.parkFamilyMemberPhoto(churchId, d.value, task.associatedWithId, kept.length);
        kept.push(d);
      }
      task.data = JSON.stringify(kept);
      task.taskType = "directoryUpdate";
    }
  }

  // Tells the church's Directory Approval Group (except the submitter) that a profile-change request is waiting.
  // The group comes from the church setting, not the task, since a member's own request carries a client-supplied assignee.
  public static async notifyReviewers(task: Task): Promise<void> {
    try {
      if (!task.churchId || !task.id) return;
      const gateway = getMembershipModuleGateway();
      const groupId = await gateway.loadSetting(task.churchId, "directoryApprovalGroupId");
      if (!groupId) return;
      const ids = (await gateway.loadGroupMemberPersonIds(task.churchId, groupId)).filter((id) => id && id !== task.createdById);
      if (ids.length === 0) return;
      const root = (SharedEnvironment.b1AdminRoot || "https://admin.b1.church").replace(/\/$/, "");
      // Fixed text: the title comes from the member's request and would otherwise become the email subject.
      const message = "A profile change request is waiting for your review.";
      await NotificationService.createNotifications(ids, task.churchId, "task", task.id, message, `${root}/serving/tasks/${task.id}`, undefined, { emailImmediate: true });
    } catch (e) {
      console.error("[DirectoryUpdateHelper] notify reviewers failed", e);
    }
  }

  // Server-side equivalent of the member self-service directory photo submission:
  // builds the Open directoryUpdate task, stores the photo, and persists it for staff approval.
  public static async createPhotoTask(churchId: string, personId: string, dataUrl: string, assignedTo?: { type: string; id: string }): Promise<Task> {
    const repos = await RepoManager.getRepos<Repos>("doing");
    const task: Task = {
      churchId,
      taskType: "directoryUpdate",
      associatedWithType: "person",
      associatedWithId: personId,
      status: "Open",
      title: "Photo",
      data: JSON.stringify([{ field: "photo", label: "Photo", value: dataUrl }])
    };
    if (assignedTo?.id) {
      task.assignedToType = assignedTo.type;
      task.assignedToId = assignedTo.id;
    }
    await this.handleDirectoryUpdate(churchId, task);
    const saved = await repos.task.save(task);
    await InternalEventBus.publish(churchId, "task.updated", saved);
    return saved;
  }

  // Bus subscriber: the membership module publishes "sso.photoSubmitted" after an SSO
  // login so the photo enters the same staff-approval flow as member self-service.
  public static onEvent = async (churchId: string, event: string, payload: unknown): Promise<void> => {
    if (event !== "sso.photoSubmitted") return;
    const photo = payload as PhotoSubmittedPayload | null;
    if (!photo?.personId || !photo?.dataUrl) return;
    await DirectoryUpdateHelper.createPhotoTask(churchId, photo.personId, photo.dataUrl, photo.assignedTo);
  };
}
