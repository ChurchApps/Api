import { RepoManager } from "../infrastructure/RepoManager.js";
import { MergeFieldHelper } from "../../modules/messaging/helpers/MergeFieldHelper.js";
import { PreferenceGateHelper } from "../../modules/messaging/helpers/PreferenceGateHelper.js";
import { WhatsAppHelper } from "../../modules/messaging/helpers/WhatsAppHelper.js";
import { NotificationHelper } from "../../modules/messaging/helpers/NotificationHelper.js";
import { ChurchEmailLimiter } from "../helpers/ChurchEmailLimiter.js";
import type { LoadedTextingConfig } from "../../modules/messaging/helpers/TextingConfigHelper.js";
import type { Repos as MessagingRepos } from "../../modules/messaging/repositories/index.js";
import type { MessagingDatabase } from "../../modules/messaging/db/DatabaseTypes.js";
import type { Connection, Conversation, DeliveryLog, Device, Message, Notification, NotificationPreference } from "../../modules/messaging/models/index.js";
import type { PersonMerge, PersonMergeCounts } from "../infrastructure/PersonReferenceMover.js";

// A notice is about something the person signed up for; WhatsApp keeps those apart from announcements.
type TextPurpose = "notice" | "announcement";

export type PersonNote = Conversation & { messages: Message[] };

interface EmailRecipient {
  firstName?: string;
  lastName?: string;
  displayName?: string;
  email: string;
  donorNumber?: string;
}

// Gateway: the only seam through which other modules read/write messaging data.
export interface MessagingModuleGateway {
  loadDevicesByPerson(churchId: string, personId: string): Promise<Device[]>;
  loadDevicesByApp(churchId: string, appName: string): Promise<Device[]>;
  // Raw row including the device secret; callers must never return it to clients.
  loadDeviceByDeviceId(deviceId: string): Promise<Device | null>;
  saveDeviceStatus(churchId: string, id: string, status: unknown, ipAddress?: string): Promise<void>;
  requestDeviceSync(churchId: string, ids: string[], requestedAt: string): Promise<number>;
  loadNotificationsByPerson(churchId: string, personId: string): Promise<Notification[]>;
  loadNotificationPreferencesByPerson(churchId: string, personId: string): Promise<NotificationPreference | undefined>;
  loadConnectionsByPerson(churchId: string, personId: string): Promise<Connection[]>;
  loadDeliveryLogsByPerson(churchId: string, personId: string): Promise<DeliveryLog[]>;
  // Person notes are conversations; the caller passes the contentTypes it is allowed to read.
  loadPersonNotes(churchId: string, personId: string, contentTypes: string[]): Promise<PersonNote[]>;
  loadConversation(churchId: string, id: string): Promise<Conversation | null>;
  // Starts a person's hidden Notes conversation with one message; returns the conversation id.
  createPersonNote(churchId: string, personId: string, title: string, text: string): Promise<string>;
  createNotifications(notifications: Notification[]): Promise<Notification[]>;
  // Render a saved EmailTemplate and send through notification funnel; returns false if template missing or no email.
  // extras fills the gift merge fields ({{amount}}, {{giftDate}}, {{fund}}, {{receipt}}) for donation-started workflows.
  sendTemplatedEmail(churchId: string, personId: string, templateId: string, recipient: EmailRecipient, churchName: string, subjectOverride?: string, extras?: Record<string, string>): Promise<boolean>;
  sendServingWorkflowMessage(churchId: string, personId: string, taskId: string, channel: "email" | "sms", person: { email?: string; mobilePhone?: string; smsOptedOut?: boolean | number; firstName?: string; lastName?: string; displayName?: string }, message: { subject: string; html: string; text: string }, churchName: string): Promise<string>;
  // Ad-hoc bulk SMS (pre-filtered recipients, capped at 500); returns { ok: false, reason: "no_provider" } if no provider.
  sendBulkText(churchId: string, recipients: BulkTextRecipient[], message: string, context?: string): Promise<BulkTextResult>;
  // Automated SMS to one person with merge fields resolved (caller checks opt-out); returns { ok: false, reason } on no_provider, insufficient_credits or provider error.
  sendPersonText(churchId: string, personId: string, recipient: TextRecipient, message: string, churchName: string, extras?: Record<string, string>, purpose?: TextPurpose): Promise<{ ok: boolean; reason?: string }>;
  // Person merge: repoints every messaging row from the removed person to the kept one. Runs in the merge's transaction.
  mergePerson(merge: PersonMerge, conversationIds: { winner?: string | null; loser?: string | null }): Promise<PersonMergeCounts & { conversationId: string | null }>;
}

interface TextRecipient {
  phoneNumber: string;
  firstName?: string;
  lastName?: string;
  displayName?: string;
  donorNumber?: string;
}

interface BulkTextRecipient {
  personId?: string;
  phoneNumber: string;
}

interface BulkTextResult {
  ok: boolean;
  reason?: string;
  sent?: number;
  failed?: number;
}

class MessagingModuleGatewayDb implements MessagingModuleGateway {
  private async repos() {
    return RepoManager.getRepos<MessagingRepos>("messaging");
  }

  public async loadDevicesByPerson(churchId: string, personId: string) {
    return (await this.repos()).device.loadByPersonId(churchId, personId);
  }

  public async loadDevicesByApp(churchId: string, appName: string) {
    const repos = await this.repos();
    return repos.device.convertAllToModel(churchId, await repos.device.loadByAppName(churchId, appName));
  }

  public async loadDeviceByDeviceId(deviceId: string) {
    return (await this.repos()).device.loadByDeviceId(deviceId);
  }

  public async saveDeviceStatus(churchId: string, id: string, status: unknown, ipAddress?: string) {
    await (await this.repos()).device.saveStatus(churchId, id, status, ipAddress);
  }

  public async requestDeviceSync(churchId: string, ids: string[], requestedAt: string) {
    return (await this.repos()).device.requestSync(churchId, ids, requestedAt);
  }

  public async loadNotificationsByPerson(churchId: string, personId: string) {
    return (await this.repos()).notification.loadByPersonId(churchId, personId);
  }

  public async loadNotificationPreferencesByPerson(churchId: string, personId: string) {
    return (await this.repos()).notificationPreference.loadByPersonId(churchId, personId);
  }

  public async loadConnectionsByPerson(churchId: string, personId: string) {
    // Lazy-load so importers of this gateway don't transitively pull Environment at module scope.
    const { KyselyPool } = await import("../infrastructure/KyselyPool.js");
    return KyselyPool.getDb<MessagingDatabase>("messaging").selectFrom("connections").selectAll()
      .where("churchId", "=", churchId)
      .where("personId", "=", personId)
      .execute();
  }

  public async loadDeliveryLogsByPerson(churchId: string, personId: string) {
    return (await this.repos()).deliveryLog.loadByPerson(churchId, personId);
  }

  public async loadPersonNotes(churchId: string, personId: string, contentTypes: string[]) {
    if (contentTypes.length === 0) return [];
    const repos = await this.repos();
    const conversations = (await Promise.all(contentTypes.map((ct) => repos.conversation.loadForContent(churchId, ct, personId)))).flat();
    return Promise.all(conversations.map(async (c) => ({ ...c, messages: await repos.message.loadForConversation(churchId, c.id) })));
  }

  public async loadConversation(churchId: string, id: string) {
    return (await this.repos()).conversation.loadById(churchId, id);
  }

  public async createPersonNote(churchId: string, personId: string, title: string, text: string) {
    const repos = await this.repos();
    const conversation = await repos.conversation.save({ churchId, contentType: "person", contentId: personId, title, dateCreated: new Date(), visibility: "hidden", allowAnonymousPosts: false });
    await repos.message.save({ churchId, conversationId: conversation.id, displayName: "Guest sign-up", timeSent: new Date(), content: text, messageType: "comment" });
    await repos.conversation.updateStats(churchId, conversation.id);
    return conversation.id as string;
  }

  public async createNotifications(notifications: Notification[]) {
    const repos = await this.repos();
    return Promise.all(notifications.map((n) => repos.notification.save(n)));
  }

  public async sendTemplatedEmail(churchId: string, personId: string, templateId: string, recipient: EmailRecipient, churchName: string, subjectOverride?: string, extras?: Record<string, string>): Promise<boolean> {
    if (!recipient?.email) return false;
    const repos = await this.repos();
    const template = await repos.emailTemplate.loadById(churchId, templateId);
    if (!template) return false;
    // An unapproved or paused church has no allowance and the send is dropped downstream; report it as not sent.
    if ((await ChurchEmailLimiter.remaining(churchId)) < 1) return false;
    const church = { name: churchName };
    // The receipt table belongs in the body; a subject only gets the plain fields.
    const subject = MergeFieldHelper.resolve(subjectOverride || template.subject || "", recipient, church, { ...extras, receipt: "" });
    const body = MergeFieldHelper.resolve(template.htmlContent || "", recipient, church, extras, { html: true });
    await NotificationHelper.createNotifications([personId], churchId, "email", templateId, subject, undefined, undefined, {
      category: "announcements",
      deliveryStartLevel: 2,
      emailImmediate: true,
      churchAuthored: true,
      emailByPerson: { [personId]: { subject, html: body } }
    });
    return true;
  }

  // Direct workflow attempt: never queues an unread-email escalation which could
  // outlive the request. The card records blocked/skipped/uncertain outcomes.
  public async sendServingWorkflowMessage(churchId: string, personId: string, taskId: string, channel: "email" | "sms", person: { email?: string; mobilePhone?: string; smsOptedOut?: boolean | number; firstName?: string; lastName?: string; displayName?: string }, message: { subject: string; html: string; text: string }, churchName: string): Promise<string> {
    const repos = await this.repos();
    const pref = await repos.notificationPreference.loadByPersonId(churchId, personId);
    const overrides = await repos.notificationPreferenceOverride.loadForPerson(churchId, personId);
    const gate = PreferenceGateHelper.evaluate(churchId, personId, "serving_schedule", channel, { pref, overrides });
    if (!gate.allow) return `skipped (${gate.reason || gate.decision})`;
    if (channel === "sms") {
      if (person.smsOptedOut || !person.mobilePhone?.trim()) return "skipped (opted out or no mobile phone)";
      const result = await this.sendPersonText(churchId, personId, { ...person, phoneNumber: person.mobilePhone.trim() }, message.text, churchName, undefined, "notice");
      return result.ok ? "sent" : `blocked (${result.reason || "provider failure"})`;
    }
    if (!person.email) return "skipped (no email)";
    return NotificationHelper.sendWorkflowEmail(churchId, personId, taskId, person.email, message.subject, message.html);
  }

  public async sendBulkText(churchId: string, recipients: BulkTextRecipient[], message: string, _context?: string): Promise<BulkTextResult> {
    const capped = recipients.slice(0, 500);
    if (capped.length === 0) return { ok: true, sent: 0, failed: 0 };

    const repos = await this.repos();
    const config = await this.getTextingConfig(repos, churchId);
    if (!config) return { ok: false, reason: "no_provider" };

    // Dynamic import keeps the texting provider dep out of this module's eager load graph.
    const { getProvider } = await import("@churchapps/texting");
    const provider = getProvider(config.providerName);

    const phones = capped.map((r) => r.phoneNumber);
    // Only check-in sends these: a page or notice to parents whose children are here now.
    const results = await provider.sendBulk({ ...config, purpose: "notice" }, phones, message);
    const successCount = results.filter((r) => r.success).length;
    const failCount = results.length - successCount;

    const savedSentText = await repos.sentText.save({
      churchId,
      groupId: null,
      message,
      recipientCount: capped.length,
      successCount,
      failCount
    });

    const logPromises: Promise<unknown>[] = [];
    capped.forEach((r, i) => {
      logPromises.push(repos.deliveryLog.save({
        churchId,
        personId: r.personId,
        contentType: "sentText",
        contentId: savedSentText.id,
        deliveryMethod: "sms",
        deliveryAddress: r.phoneNumber,
        success: results[i]?.success ?? false,
        errorMessage: WhatsAppHelper.note(results[i])
      }));
    });
    await Promise.allSettled(logPromises);

    return { ok: true, sent: successCount, failed: failCount };
  }

  public async sendPersonText(churchId: string, personId: string, recipient: TextRecipient, template: string, churchName: string, extras?: Record<string, string>, purpose: TextPurpose = "announcement"): Promise<{ ok: boolean; reason?: string }> {
    const phoneNumber = recipient.phoneNumber;
    const message = MergeFieldHelper.resolve(template, recipient, { name: churchName }, extras).slice(0, 1600);
    const repos = await this.repos();
    const config = await this.getTextingConfig(repos, churchId);
    if (!config) return { ok: false, reason: "no_provider" };

    const { getProvider } = await import("@churchapps/texting");
    const provider = getProvider(config.providerName);
    if (provider.capabilities.addSubscriber) await provider.addSubscriber(config, phoneNumber, { firstName: recipient.firstName || "", lastName: recipient.lastName || "" });
    const result = await provider.sendMessage({ ...config, purpose }, phoneNumber, message);
    if (!result.success && result.error?.includes("insufficient_credits")) return { ok: false, reason: "insufficient_credits" };

    const savedSentText = await repos.sentText.save({
      churchId,
      recipientPersonId: personId,
      senderPersonId: null,
      message,
      recipientCount: 1,
      successCount: result.success ? 1 : 0,
      failCount: result.success ? 0 : 1
    });
    await repos.deliveryLog.save({
      churchId,
      personId,
      contentType: "sentText",
      contentId: savedSentText.id,
      deliveryMethod: "sms",
      deliveryAddress: phoneNumber,
      success: result.success,
      errorMessage: WhatsAppHelper.note(result)
    });

    return result.success ? { ok: true } : { ok: false, reason: result.error || "send_failed" };
  }

  private async getTextingConfig(repos: MessagingRepos, churchId: string): Promise<LoadedTextingConfig | null> {
    const { TextingConfigHelper } = await import("../../modules/messaging/helpers/TextingConfigHelper.js");
    return TextingConfigHelper.load(repos.textingProvider, churchId);
  }

  public async mergePerson(merge: PersonMerge, conversationIds: { winner?: string | null; loser?: string | null }) {
    const { mergeMessagingPerson } = await import("../../modules/messaging/helpers/PersonMerge.js");
    return mergeMessagingPerson(merge, conversationIds);
  }
}

let _instance: MessagingModuleGateway;
export const getMessagingModuleGateway = (): MessagingModuleGateway => (_instance ??= new MessagingModuleGatewayDb());
