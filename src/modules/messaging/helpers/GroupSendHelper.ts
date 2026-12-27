import crypto from "crypto";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getProvider, type TextingSendResult } from "@churchapps/texting";
import { AppUrlHelper } from "../../../shared/helpers/AppUrlHelper.js";
import { ChurchEmailLimiter } from "../../../shared/helpers/ChurchEmailLimiter.js";
import { TransactionalEmailHelper } from "../../../shared/helpers/TransactionalEmailHelper.js";
import { RepoManager } from "../../../shared/infrastructure/RepoManager.js";
import { DeliveryLog, ScheduledNotification } from "../models/index.js";
import { Repos } from "../repositories/index.js";
import type { ForeignPersonRow, MembershipRepos } from "./ForeignRepos.js";
import { GroupEmailOptOutHelper } from "./GroupEmailOptOutHelper.js";
import { MergeFieldHelper, type MergeFieldPerson } from "./MergeFieldHelper.js";
import { TextingConfigHelper } from "./TextingConfigHelper.js";
import { WhatsAppHelper } from "./WhatsAppHelper.js";

const REQUEST_MS = 10 * 1000; // what the sender waits for; a small send is finished by then
const TIMER_MS = 40 * 1000; // per church per timer run
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_TEXT_LENGTH = 1600;
const EMAIL_BATCH = 5;
const TEXT_BATCH = 10;
const BULK_BATCH = 100;
// These send a "bulk" text one request at a time, so there is nothing to gain from a large batch.
const NO_BULK = ["Twilio", "TextInChurch", "WhatsApp"];

const EMAIL_OPTED_OUT = "Opted out of group email";
const TEXT_OPTED_OUT = "Opted out of text messages";
const INTERRUPTED = "Interrupted while sending, so it may not have arrived";
const NO_CREDITS = "insufficient_credits";

export interface GroupSendRecipient { personId: string; address: string }

// The people a send leaves out, kept so the sender still sees them once the send is finished.
interface Skipped { totalMembers: number; noAddressCount: number; optedOutCount: number }

interface Payload extends Skipped {
  html?: string;
  replyTo?: string;
  copyTo?: { personId?: string; email: string; firstName?: string; lastName?: string };
  copySent?: boolean;
  text?: string;
  sentTextId?: string;
}

export interface GroupSendProgress {
  jobId: string;
  finished: boolean;
  totalMembers: number;
  recipientCount: number;
  successCount: number;
  failCount: number;
  pendingCount: number;
  optedOutCount: number;
  noEmailCount?: number;
  noPhoneCount?: number;
  copySent?: boolean;
}

interface NewSend { churchId: string; senderPersonId?: string; groupId?: string; sendKey?: unknown }
interface NewEmail extends NewSend { subject: string; html: string; replyTo?: string; copyTo?: Payload["copyTo"]; recipients: GroupSendRecipient[]; skipped: Skipped }
interface NewText extends NewSend { message: string; recipients: GroupSendRecipient[]; optedOut: GroupSendRecipient[]; skipped: Skipped }

// Email and texts staff write to a group or a list of people. The recipients are saved first as delivery-log rows
// with no outcome, then sent a few at a time: for a few seconds in the request, and the rest by the one-minute timer.
// A row is marked before its message goes out and is never sent twice, even when a worker dies part-way.
export class GroupSendHelper {
  // The browser makes one key per press of Send, so a request that is sent again finds the first one.
  static jobId(churchId: string, sendKey: unknown): string {
    if (typeof sendKey !== "string" || !/^[\w-]{16,64}$/.test(sendKey)) return UniqueIdHelper.shortId();
    return crypto.createHash("sha256").update(`${churchId}:${sendKey}`).digest("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, 11);
  }

  // Null when the church's email allowance does not cover it; nothing is sent then.
  static async queueEmail(repos: Repos, send: NewEmail): Promise<GroupSendProgress | null> {
    const payload: Payload = { ...send.skipped, html: send.html, replyTo: send.replyTo, copyTo: send.copyTo };
    return this.start(repos, send, "email", send.subject, payload, async (id) =>
      !!(await ChurchEmailLimiter.reserve(send.churchId, "email", send.recipients.map((r) => ({ address: r.address, personId: r.personId, contentId: id })), true)));
  }

  static async queueText(repos: Repos, send: NewText): Promise<GroupSendProgress | null> {
    const { churchId } = send;
    // Opted-out people get a row of their own, so the count comes from those rows.
    const payload: Payload = { ...send.skipped, optedOutCount: 0, text: send.message };
    return this.start(repos, send, "text", "Text message", payload, async (id) => {
      const sentText = await repos.sentText.save({ churchId, groupId: send.groupId, senderPersonId: send.senderPersonId, message: send.message, recipientCount: send.recipients.length, successCount: 0, failCount: 0 });
      await repos.groupSend.saveMessage(churchId, id, JSON.stringify({ ...payload, sentTextId: sentText.id }));
      const row = (r: GroupSendRecipient): DeliveryLog => ({ churchId, personId: r.personId, contentType: "sentText", contentId: sentText.id, deliveryMethod: "sms", deliveryAddress: r.address });
      await repos.deliveryLog.createMany([
        ...send.recipients.map((r) => ({ ...row(r), success: null as boolean | null })),
        ...send.optedOut.map((r) => ({ ...row(r), success: false, errorMessage: TEXT_OPTED_OUT }))
      ]);
      return true;
    });
  }

  private static async start(repos: Repos, send: NewSend, audience: "email" | "text", title: string, payload: Payload, saveRecipients: (id: string) => Promise<boolean>): Promise<GroupSendProgress | null> {
    const id = this.jobId(send.churchId, send.sendKey);
    const isNew = await repos.groupSend.create({ id, churchId: send.churchId, audience, groupId: send.groupId, title, message: JSON.stringify(payload), createdByPersonId: send.senderPersonId });
    if (!isNew) return this.progress(repos, send.churchId, id);
    let saved = false;
    try {
      saved = await saveRecipients(id);
    } finally {
      // Nothing has been sent, so the same press may be tried again.
      if (!saved) await repos.groupSend.delete(send.churchId, id);
    }
    if (!saved) return null;
    await repos.groupSend.queue(send.churchId, id);
    try {
      await this.run(repos, send.churchId, id, Date.now() + REQUEST_MS);
    } catch (e) {
      // The job is safely queued; the timer carries on with it.
      console.error("[groupSend] will continue in the background:", e);
    }
    return this.progress(repos, send.churchId, id);
  }

  static async progress(repos: Repos, churchId: string, id: string): Promise<GroupSendProgress | null> {
    const job = await repos.groupSend.load(churchId, id);
    if (!job) return null;
    const payload: Payload = JSON.parse(job.message);
    const counts = await this.counts(repos, job, payload);
    return {
      jobId: id,
      finished: job.status === "done",
      totalMembers: payload.totalMembers,
      recipientCount: counts.sent + counts.failed + counts.waiting,
      successCount: counts.sent,
      failCount: counts.failed,
      pendingCount: counts.waiting,
      optedOutCount: payload.optedOutCount + counts.optedOut,
      ...(job.audience === "email" ? { noEmailCount: payload.noAddressCount, copySent: payload.copySent } : { noPhoneCount: payload.noAddressCount })
    };
  }

  // True when the texting account had no credit for anyone.
  static async outOfCredits(repos: Repos, churchId: string, id: string): Promise<boolean> {
    const job = await repos.groupSend.load(churchId, id);
    const payload: Payload = JSON.parse(job?.message || "{}");
    if (!payload.sentTextId) return false;
    const rows = (await repos.deliveryLog.loadByContent(churchId, "sentText", payload.sentTextId)).filter((r) => r.errorMessage !== TEXT_OPTED_OUT);
    return rows.length > 0 && rows.every((r) => !r.success && !!r.errorMessage?.includes(NO_CREDITS));
  }

  // One-minute timer: carries on with whatever the requests left.
  static async processDue(repos: Repos): Promise<{ groupSends: number }> {
    const deadline = Date.now() + TIMER_MS;
    const errors: unknown[] = [];
    let groupSends = 0;
    for (const job of await repos.groupSend.loadDue()) {
      if (Date.now() >= deadline) break;
      try {
        if (await this.run(repos, job.churchId, job.id, deadline)) groupSends++;
      } catch (e) {
        errors.push(e);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Group sends failed: " + errors.map((e) => (e as Error)?.message || String(e)).join("; "));
    return { groupSends };
  }

  private static async run(repos: Repos, churchId: string, id: string, deadline: number): Promise<boolean> {
    if (!(await repos.groupSend.claim(churchId, id))) return false;
    const job = await repos.groupSend.load(churchId, id);
    const payload: Payload = JSON.parse(job.message);
    const [contentType, contentId] = this.content(job, payload);

    if (contentId) {
      // This worker holds the only claim, so a row still marked as sending belongs to one that died.
      await repos.deliveryLog.failInterrupted(churchId, contentType, contentId, INTERRUPTED);
      if (Date.now() - new Date(job.sendAt).getTime() > MAX_AGE_MS) await repos.deliveryLog.failWaiting(churchId, contentType, contentId, "Could not be sent within a day");
      const finished = job.audience === "email" ? await this.sendEmails(repos, job, payload, deadline) : await this.sendTexts(repos, job, payload, deadline);
      if (!finished) {
        await this.saveTextCounts(repos, job, payload);
        await repos.groupSend.release(churchId, id);
        return true;
      }
    }

    await this.saveTextCounts(repos, job, payload);
    const counts = await this.counts(repos, job, payload);
    // The message itself is not needed any more; keep what the sender is shown.
    const { totalMembers, noAddressCount, optedOutCount, sentTextId, copySent } = payload;
    await repos.groupSend.finish(churchId, id, JSON.stringify({ totalMembers, noAddressCount, optedOutCount, sentTextId, copySent }), counts.sent + counts.failed, counts.sent);
    return true;
  }

  private static content(job: ScheduledNotification, payload: Payload): [string, string | undefined] {
    return job.audience === "email" ? ["email", job.id] : ["sentText", payload.sentTextId];
  }

  private static async counts(repos: Repos, job: ScheduledNotification, payload: Payload) {
    const [contentType, contentId] = this.content(job, payload);
    if (!contentId) return { sent: 0, waiting: 0, optedOut: 0, failed: 0 };
    return repos.deliveryLog.countOutcomes(job.churchId, contentType, contentId, job.audience === "email" ? EMAIL_OPTED_OUT : TEXT_OPTED_OUT);
  }

  private static async saveTextCounts(repos: Repos, job: ScheduledNotification, payload: Payload) {
    if (!payload.sentTextId) return;
    const { sent, failed, waiting } = await this.counts(repos, job, payload);
    await repos.sentText.save({ id: payload.sentTextId, churchId: job.churchId, recipientCount: sent + failed + waiting, successCount: sent, failCount: failed });
  }

  private static async loadPeople(churchId: string, rows: DeliveryLog[]): Promise<Map<string, ForeignPersonRow>> {
    const membership = await RepoManager.getRepos<MembershipRepos>("membership");
    const people = await membership.person.loadByIds(churchId, rows.map((r) => r.personId).filter(Boolean));
    return new Map(people.map((p) => [p.id, p]));
  }

  private static async loadChurch(churchId: string): Promise<{ name: string; appUrl: string; logoUrl?: string }> {
    let name = "";
    let appUrl = "";
    let logoUrl: string | undefined;
    try {
      const membership = await RepoManager.getRepos<MembershipRepos>("membership");
      const church = await membership.church.load(churchId, churchId);
      name = church?.name || "";
      if (church?.subDomain) appUrl = AppUrlHelper.b1AppUrl(church.subDomain);
      const settings = await membership.setting.loadMulipleChurches(["logoLight"], [churchId]);
      logoUrl = TransactionalEmailHelper.logoUrl(settings?.[0]?.value);
    } catch { /* church name, site and logo are optional */ }
    return { name, appUrl, logoUrl };
  }

  // Both senders return false when time ran out with people still waiting.
  private static async sendEmails(repos: Repos, job: ScheduledNotification, payload: Payload, deadline: number): Promise<boolean> {
    const { churchId } = job;
    const status = await ChurchEmailLimiter.status(churchId);
    if (!status.approved || status.paused) await repos.deliveryLog.failWaiting(churchId, "email", job.id, "Group email is paused for this church");

    const church = await this.loadChurch(churchId);
    const from = TransactionalEmailHelper.fromAddress(church.name);
    const deliver = (to: string, person: MergeFieldPerson, footer = "", appUrl = "", replyTo?: string, headers?: Record<string, string>) =>
      TransactionalEmailHelper.sendTransactional(
        from, to, church.name || "B1", appUrl, MergeFieldHelper.resolve(job.title, person, church), this.messageBlock(MergeFieldHelper.resolve(payload.html || "", person, church, undefined, { html: true })) + footer, "ChurchEmailTemplate.html", replyTo, church.logoUrl, headers
      );

    while (true) {
      if (Date.now() >= deadline) {
        if ((await this.counts(repos, job, payload)).waiting) return false;
        break;
      }
      const rows = await repos.deliveryLog.claimWaiting(churchId, "email", job.id, EMAIL_BATCH);
      if (!rows.length) break;
      const people = await this.loadPeople(churchId, rows);
      const optedOut = await GroupEmailOptOutHelper.loadOptedOut(repos, churchId);
      for (const row of rows) {
        if (optedOut.has(row.personId)) {
          await ChurchEmailLimiter.settle(churchId, row.id, false, EMAIL_OPTED_OUT);
          continue;
        }
        const person = people.get(row.personId);
        const url = GroupEmailOptOutHelper.url(churchId, row.personId);
        const names = { firstName: person?.firstName || "", lastName: person?.lastName || "", displayName: person?.displayName || "", email: row.deliveryAddress };
        let error = "";
        try {
          await deliver(row.deliveryAddress, names, this.unsubscribeFooter(url), church.appUrl, payload.replyTo, GroupEmailOptOutHelper.headers(url));
        } catch (e) {
          error = (e as Error)?.message || "Send failed";
        }
        await ChurchEmailLimiter.settle(churchId, row.id, !error, error || undefined);
      }
    }

    if (payload.copyTo && (await this.counts(repos, job, payload)).sent > 0) {
      const { email, personId, firstName = "", lastName = "" } = payload.copyTo;
      payload.copyTo = undefined;
      payload.copySent = false;
      // Saved first, so a second worker doesn't send a second copy.
      await repos.groupSend.saveMessage(churchId, job.id, JSON.stringify(payload));
      // The copy counts against the allowance like the rest, with merge fields filled in for the sender.
      const reserved = await ChurchEmailLimiter.reserve(churchId, "email", [{ address: email, personId }]);
      if (reserved) {
        let error = "";
        try {
          await deliver(email, { firstName, lastName, displayName: [firstName, lastName].filter(Boolean).join(" "), email });
          payload.copySent = true;
        } catch (e) {
          error = (e as Error)?.message || "Send failed";
        }
        await ChurchEmailLimiter.settle(churchId, reserved[0], !error, error || undefined);
      }
    }
    return true;
  }

  // The church layout centers and fades its contents; the composer preview shows plain left aligned, dark text.
  private static messageBlock(html: string): string {
    return `<div style="text-align:left;color:#222222;">${html}</div>`;
  }

  private static unsubscribeFooter(url: string): string {
    return `<p style="font-size:12px;color:#777;margin-top:24px;">Don't want group email from this church? <a href="${url}">Unsubscribe</a></p>`;
  }

  private static async sendTexts(repos: Repos, job: ScheduledNotification, payload: Payload, deadline: number): Promise<boolean> {
    const { churchId } = job;
    const contentId = payload.sentTextId;
    const message = payload.text || "";
    const config = await TextingConfigHelper.load(repos.textingProvider, churchId);
    if (!config) {
      await repos.deliveryLog.failWaiting(churchId, "sentText", contentId, "No texting provider configured");
      return true;
    }
    const provider = getProvider(config.providerName);
    // Placeholders need one resolved text per person; otherwise the provider takes many numbers at once.
    const merge = message.includes("{{");
    const oneByOne = merge || NO_BULK.includes(provider.name);
    const church = merge ? await this.loadChurch(churchId) : undefined;

    while (Date.now() < deadline) {
      const claimed = await repos.deliveryLog.claimWaiting(churchId, "sentText", contentId, oneByOne ? TEXT_BATCH : BULK_BATCH);
      if (!claimed.length) return true;
      const people = await this.loadPeople(churchId, claimed);
      const rows: DeliveryLog[] = [];
      for (const row of claimed) {
        if (people.get(row.personId)?.smsOptedOut) await repos.deliveryLog.markAttempt(churchId, row.id, false, TEXT_OPTED_OUT);
        else rows.push(row);
      }
      if (!rows.length) continue;

      if (provider.capabilities.addSubscriber) {
        await Promise.allSettled(rows.map((r) => provider.addSubscriber(config, r.deliveryAddress, { firstName: people.get(r.personId)?.firstName || "", lastName: people.get(r.personId)?.lastName || "" })));
      }
      let results: TextingSendResult[];
      try {
        results = oneByOne
          ? await Promise.all(rows.map((r) => provider.sendMessage(config, r.deliveryAddress, merge ? MergeFieldHelper.resolve(message, people.get(r.personId) || {}, church).slice(0, MAX_TEXT_LENGTH) : message)))
          : await provider.sendBulk(config, rows.map((r) => r.deliveryAddress), message);
      } catch (e) {
        results = rows.map(() => ({ success: false, error: (e as Error)?.message || "Send failed" }));
      }
      for (let i = 0; i < rows.length; i++) await repos.deliveryLog.markAttempt(churchId, rows[i].id, results[i]?.success ?? false, WhatsAppHelper.note(results[i]));
      // No one else will get through either.
      if (rows.every((_r, i) => results[i]?.error?.includes(NO_CREDITS))) await repos.deliveryLog.failWaiting(churchId, "sentText", contentId, NO_CREDITS);
    }
    return !(await this.counts(repos, job, payload)).waiting;
  }
}
