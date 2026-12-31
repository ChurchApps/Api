import { getMembershipModuleGateway, getMessagingModuleGateway } from "../../../shared/modules/index.js";
import { groupOverviewByPerson, OverviewEmailRow } from "./MatrixEmailHelper.js";

// Serving overview "Text Volunteers": one text per assigned volunteer in the date range, through the church's own provider. Skips opted-out people, missing numbers, and repeat numbers (shared family phones).

const RECIPIENT_CAP = 200;

// Same shape as the group texting preview/send responses so B1Admin's SendTextDialog renders either.
export interface MatrixTextResult {
  totalMembers: number;
  eligibleCount: number;
  optedOutCount: number;
  noPhoneCount: number;
  capped: boolean;
  recipientCount?: number;
  successCount?: number;
  failCount?: number;
  error?: string;
}

const phoneKey = (phone: string) => phone.replace(/\D/g, "").replace(/^1(\d{10})$/, "$1");

export class MatrixTextHelper {
  public static async resolve(churchId: string, rows: OverviewEmailRow[]) {
    const schedules = groupOverviewByPerson(rows);
    const capped = schedules.length > RECIPIENT_CAP;
    const membership = getMembershipModuleGateway();
    const eligible: { personId: string; phoneNumber: string; firstName?: string; lastName?: string; displayName?: string; childName?: string }[] = [];
    let optedOutCount = 0;
    let noPhoneCount = 0;
    const seen = new Set<string>();
    const capSchedules = schedules.slice(0, RECIPIENT_CAP);
    const parents = (await membership.loadParents(churchId, capSchedules.map((s) => s.personId))).filter((p) => p.mobilePhone.trim() && !p.smsOptedOut);
    for (const sched of capSchedules) {
      const own = parents.filter((p) => p.childId === sched.personId);
      const person = await membership.loadPerson(churchId, sched.personId);
      const phoneNumber = (person?.mobilePhone || "").trim();
      if (!person || !phoneNumber) { if (!own.length) noPhoneCount++; continue; }
      if (person.smsOptedOut === true || person.smsOptedOut === 1) { optedOutCount++; continue; }
      const key = phoneKey(phoneNumber);
      if (own.some((p) => phoneKey(p.mobilePhone) === key)) continue; // reached through the parent
      if (seen.has(key)) continue;
      seen.add(key);
      eligible.push({ personId: sched.personId, phoneNumber, firstName: person.firstName, lastName: person.lastName, displayName: person.displayName });
    }
    // A child's parents get it too, unless that phone is already getting this text.
    for (const parent of parents) {
      const key = phoneKey(parent.mobilePhone);
      if (seen.has(key)) continue;
      seen.add(key);
      eligible.push({ personId: parent.personId, phoneNumber: parent.mobilePhone.trim(), firstName: parent.firstName, lastName: parent.lastName, displayName: parent.displayName, childName: parent.childName });
    }
    return { totalMembers: schedules.length, eligible, optedOutCount, noPhoneCount, capped };
  }

  public static async preview(churchId: string, rows: OverviewEmailRow[]): Promise<MatrixTextResult> {
    const { eligible, ...counts } = await this.resolve(churchId, rows);
    return { ...counts, eligibleCount: eligible.length };
  }

  public static async send(churchId: string, rows: OverviewEmailRow[], message: string): Promise<MatrixTextResult> {
    const { eligible, ...counts } = await this.resolve(churchId, rows);
    const church = await getMembershipModuleGateway().loadChurch(churchId);
    const messaging = getMessagingModuleGateway();
    let successCount = 0;
    let failCount = 0;
    for (const recipient of eligible) {
      const result = await messaging.sendPersonText(churchId, recipient.personId, recipient, recipient.childName ? `For ${recipient.childName}: ${message}` : message, church?.name || "");
      if (result.ok) successCount++;
      else if (result.reason === "no_provider" || result.reason === "insufficient_credits") return { ...counts, eligibleCount: eligible.length, recipientCount: eligible.length, successCount, failCount, error: result.reason };
      else failCount++;
    }
    return { ...counts, eligibleCount: eligible.length, recipientCount: eligible.length, successCount, failCount };
  }
}
