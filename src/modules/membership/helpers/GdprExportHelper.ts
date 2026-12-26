import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Repos } from "../repositories/index.js";
import { loadGrouped } from "./loadGrouped.js";
import { CustomFieldHelper } from "./CustomFieldHelper.js";
import { CustomFieldPermissionHelper } from "./CustomFieldPermissionHelper.js";
import {
  getGivingModuleGateway,
  getAttendanceModuleGateway,
  getMessagingModuleGateway,
  getDoingModuleGateway,
  getContentModuleGateway
} from "../../../shared/modules/index.js";

export interface GdprExportOptions {
  includeConfidentialNotes?: boolean;
  /** The caller: custom field values whose config.permissions.view they lack are left out. Without it, every restricted field is. */
  au?: AuthenticatedUser;
}

// The membership repo methods the export reads; the full Repos satisfies it.
interface MembershipRepos {
  person: Pick<Repos["person"], "load">;
  household: Pick<Repos["household"], "load">;
  groupMember: Pick<Repos["groupMember"], "loadForPerson">;
  groupJoinRequest: Pick<Repos["groupJoinRequest"], "loadForPerson">;
  visibilityPreference: Pick<Repos["visibilityPreference"], "loadForPerson">;
  personFieldValue: Pick<Repos["personFieldValue"], "loadForPerson">;
  customField: Pick<Repos["customField"], "loadByChurch" | "convertAllToModel">;
  memberPermission: Pick<Repos["memberPermission"], "loadFormsByPerson">;
  formSubmission: Pick<Repos["formSubmission"], "loadForContent">;
  answer: Pick<Repos["answer"], "loadForFormSubmissions">;
}

async function resolveDatasets<T extends Record<string, Promise<unknown>>>(datasets: T) {
  const entries = await Promise.all(Object.entries(datasets).map(async ([name, data]) => [name, await data] as const));
  return Object.fromEntries(entries) as { [K in keyof T]: Awaited<T[K]> };
}

export class GdprExportHelper {

  // Private messages are left out on purpose: only the people in a conversation may read them.
  public static async exportPersonData(churchId: string, personId: string, membershipRepos: MembershipRepos, options: GdprExportOptions = {}) {
    const giving = getGivingModuleGateway();
    const attendance = getAttendanceModuleGateway();
    const messaging = getMessagingModuleGateway();
    const doing = getDoingModuleGateway();
    const content = getContentModuleGateway();

    const noteTypes = options.includeConfidentialNotes ? ["person", "personConfidential"] : ["person"];

    const { person, ...datasets } = await resolveDatasets({
      person: membershipRepos.person.load(churchId, personId),
      groups: membershipRepos.groupMember.loadForPerson(churchId, personId),
      groupJoinRequests: membershipRepos.groupJoinRequest.loadForPerson(churchId, personId),
      visibilityPreferences: membershipRepos.visibilityPreference.loadForPerson(churchId, personId),
      customFieldValues: this.loadVisibleFieldValues(churchId, personId, membershipRepos, options.au),
      memberPermissions: membershipRepos.memberPermission.loadFormsByPerson(churchId, personId),
      formSubmissions: this.loadFormSubmissions(churchId, personId, membershipRepos),
      donations: giving.loadDonationsByPerson(churchId, personId),
      customers: giving.loadCustomersByPerson(churchId, personId),
      subscriptions: giving.loadSubscriptionsByPerson(churchId, personId),
      paymentMethods: giving.loadPaymentMethodsByPerson(churchId, personId),
      visits: attendance.loadVisitsByPerson(churchId, personId),
      devices: messaging.loadDevicesByPerson(churchId, personId),
      connections: messaging.loadConnectionsByPerson(churchId, personId),
      deliveryLogs: messaging.loadDeliveryLogsByPerson(churchId, personId),
      notifications: messaging.loadNotificationsByPerson(churchId, personId),
      notificationPreferences: messaging.loadNotificationPreferencesByPerson(churchId, personId),
      notes: messaging.loadPersonNotes(churchId, personId, noteTypes),
      assignments: doing.loadAssignmentsByPerson(churchId, personId),
      blockoutDates: doing.loadBlockoutDatesByPerson(churchId, personId),
      tasks: doing.loadTasksByPerson(churchId, personId),
      registrations: content.loadRegistrationsByPerson(churchId, personId),
      registrationMembers: content.loadRegistrationMembersByPerson(churchId, personId),
      eventRsvps: content.loadEventRsvpsByPerson(churchId, personId),
      eventBookings: content.loadEventBookingsByPerson(churchId, personId),
      documents: content.loadPersonDocuments(churchId, personId)
    });
    const household = person?.householdId ? await membershipRepos.household.load(churchId, person.householdId) : null;

    return {
      exportedAt: new Date().toISOString(),
      confidentialNotesIncluded: !!options.includeConfidentialNotes,
      person,
      household,
      ...datasets
    };
  }

  private static async loadVisibleFieldValues(churchId: string, personId: string, membershipRepos: MembershipRepos, au: AuthenticatedUser | undefined) {
    const [values, fieldRows] = await Promise.all([
      membershipRepos.personFieldValue.loadForPerson(churchId, personId),
      membershipRepos.customField.loadByChurch(churchId, "person", true)
    ]);
    const visible = new Set(membershipRepos.customField.convertAllToModel(fieldRows)
      .filter((f) => (au ? CustomFieldPermissionHelper.canViewField(au, f) : !CustomFieldHelper.fieldPermissions(f).view))
      .map((f) => f.id));
    return values.filter((v) => visible.has(v.fieldId));
  }

  private static async loadFormSubmissions(churchId: string, personId: string, membershipRepos: MembershipRepos) {
    const submissions = await membershipRepos.formSubmission.loadForContent(churchId, "person", personId) || [];
    const answers = await loadGrouped(
      submissions.map((s) => s.id),
      (ids) => membershipRepos.answer.loadForFormSubmissions(churchId, ids),
      (answer) => answer.formSubmissionId
    );
    return submissions.map((s) => ({ ...s, answers: answers.get(s.id) || [] }));
  }
}
