import { controller, httpGet, httpPost, httpDelete, requestParam } from "inversify-express-utils";
import express from "express";
import axios from "axios";
import { MessagingBaseController } from "./MessagingBaseController.js";
import { TextingProvider, SentText, DeliveryLog } from "../models/index.js";
import { EncryptionHelper } from "@churchapps/apihelper";
import { getProvider, type TextingProviderConfig, type WhatsAppProvider, type WhatsAppStarter } from "@churchapps/texting";
import { Environment } from "../../../shared/helpers/Environment.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";
import { TextingConfigHelper } from "../helpers/TextingConfigHelper.js";
import { MergeFieldHelper } from "../helpers/MergeFieldHelper.js";
import { GroupSendHelper } from "../helpers/GroupSendHelper.js";
import { SmsOptOutHelper } from "../helpers/SmsOptOutHelper.js";
import { WhatsAppHelper } from "../helpers/WhatsAppHelper.js";
import { RepoManager } from "../../../shared/infrastructure/RepoManager.js";
import type { MembershipRepos } from "../helpers/ForeignRepos.js";

interface GroupMemberDetail {
  personId: string;
  displayName: string;
  firstName: string;
  lastName: string;
  mobilePhone: string;
  optedOut: boolean;
}

// One row of the membership API's /groupmembers response; only the fields read here.
interface GroupMemberApiRow {
  personId: string;
  person?: {
    name?: { display?: string; first?: string; last?: string };
    contactInfo?: { mobilePhone?: string };
    smsOptedOut?: boolean | number;
  };
}

interface CategorizedRecipients {
  eligible: GroupMemberDetail[];
  optedOut: GroupMemberDetail[];
  noPhone: GroupMemberDetail[];
}

@controller("/messaging/texting")
export class TextingController extends MessagingBaseController {

  @httpGet("/providers")
  public async getProviders(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send) && !au.checkAccess(Permissions.settings.edit)) return this.json({}, 401);
      const providers = await this.repos.textingProvider.loadByChurchId(au.churchId);
      const result = this.repos.textingProvider.convertAllToModel(providers);
      // Never return raw credentials to the frontend
      return result.map((p: TextingProvider) => ({ ...p, apiKey: p.apiKey ? "********" : "", apiSecret: p.apiSecret ? "********" : "" }));
    });
  }

  // Any signed-in church user: lets reminder editors and member settings show "Text" only when the church can send texts.
  @httpGet("/status")
  public async getStatus(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.churchId) return this.json({}, 401);
      const providers = this.repos.textingProvider.convertAllToModel(await this.repos.textingProvider.loadByChurchId(au.churchId));
      const isWhatsApp = providers[0]?.provider?.toLowerCase() === "whatsapp";
      return { enabled: !!providers[0]?.enabled, channel: isWhatsApp ? "whatsapp" : "sms" }; // TextingConfigHelper.load uses only the first row, so match it without decrypting credentials
    });
  }

  // Webhook URL the church pastes into its provider so STOP replies opt people out here too.
  @httpGet("/inboundUrl")
  public async getInboundUrl(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send) && !au.checkAccess(Permissions.settings.edit)) return this.json({}, 401);
      return { url: SmsOptOutHelper.inboundUrl(au.churchId), verifyToken: SmsOptOutHelper.token(au.churchId) };
    });
  }

  // Meta checks the webhook address once, when the church pastes it in: it wants its challenge back.
  @httpGet("/inbound/:churchId/:token")
  public async verifyInbound(@requestParam("churchId") churchId: string, @requestParam("token") token: string, req: express.Request, res: express.Response): Promise<unknown> {
    const query = req.query as Record<string, unknown>;
    const ok = SmsOptOutHelper.verify(churchId, token) && query["hub.mode"] === "subscribe" && SmsOptOutHelper.verify(churchId, String(query["hub.verify_token"] || ""));
    return res.status(ok ? 200 : 403).type("text/plain").send(ok ? String(query["hub.challenge"] || "") : "");
  }

  // Unauthenticated provider webhook; the HMAC token in the path ties it to one church. Replies other than STOP/START are acknowledged and ignored.
  @httpPost("/inbound/:churchId/:token")
  public async inbound(@requestParam("churchId") churchId: string, @requestParam("token") token: string, req: express.Request<{}, {}, unknown>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      if (!SmsOptOutHelper.verify(churchId, token)) return this.json({}, 401);
      if (WhatsAppHelper.isWebhook(req.body)) return this.whatsAppInbound(churchId, req.body);
      const { from, text } = SmsOptOutHelper.parse(req.body);
      if (from && SmsOptOutHelper.isStart(text)) return { optedIn: await SmsOptOutHelper.optIn(churchId, from) };
      if (!from || !SmsOptOutHelper.isStop(text)) return { optedOut: 0 };
      return { optedOut: await SmsOptOutHelper.optOut(churchId, from) };
    });
  }

  @httpPost("/providers")
  public async saveProvider(req: express.Request<{}, {}, TextingProvider[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const saved = await Promise.all(
        req.body.map(async (provider) => {
          provider.churchId = au.churchId;

          // Load existing record if we need to preserve masked credentials
          let existing: TextingProvider | null = null;
          if (provider.apiKey === "********" || provider.apiSecret === "********") {
            const rows = await this.repos.textingProvider.loadByChurchId(au.churchId);
            const arr = this.repos.textingProvider.convertAllToModel(rows);
            if (arr.length > 0) existing = arr[0];
          }

          // Encrypt new values or keep existing for masked ones
          if (provider.apiKey && provider.apiKey !== "********") {
            provider.apiKey = EncryptionHelper.encrypt(provider.apiKey);
          } else if (provider.apiKey === "********" && existing) {
            provider.apiKey = existing.apiKey;
          }

          if (provider.apiSecret && provider.apiSecret !== "********") {
            provider.apiSecret = EncryptionHelper.encrypt(provider.apiSecret);
          } else if (provider.apiSecret === "********" && existing) {
            provider.apiSecret = existing.apiSecret;
          }
          return this.repos.textingProvider.save(provider);
        })
      );
      const result = this.repos.textingProvider.convertAllToModel(saved);
      return result.map((p: TextingProvider) => ({ ...p, apiSecret: "********", apiKey: "********" }));
    });
  }

  @httpDelete("/providers/:id")
  public async deleteProvider(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      await this.repos.textingProvider.delete(au.churchId, id);
      return this.json({});
    });
  }

  @httpGet("/credits")
  public async getCredits(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const config = await this.getProviderConfig(au.churchId);
      if (!config) return { configured: false, supported: false };
      if (config.providerName.toLowerCase() !== "ministrystuff") return { configured: true, supported: false };
      try {
        const url = Environment.ministryStuffApi + "/check/credits?churchId=" + encodeURIComponent(au.churchId) + "&creditType=texting";
        const resp = await axios.get<Record<string, unknown>>(url, { headers: { "X-Service-Key": Environment.ministryStuffServiceKey } });
        return { configured: true, supported: true, ...resp.data };
      } catch {
        return { configured: true, supported: true, hasCredits: false, error: "unavailable" };
      }
    });
  }

  @httpGet("/preview/:groupId")
  public async previewGroup(@requestParam("groupId") groupId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const members = await this.getGroupMemberDetails(au.churchId, groupId, au.jwt);
      const { eligible, optedOut, noPhone } = this.categorizeRecipients(members);
      return {
        totalMembers: members.length,
        eligibleCount: eligible.length,
        optedOutCount: optedOut.length,
        noPhoneCount: noPhone.length,
        eligible: eligible.map(m => ({ personId: m.personId, displayName: m.displayName })),
        optedOut: optedOut.map(m => ({ personId: m.personId, displayName: m.displayName })),
        noPhone: noPhone.map(m => ({ personId: m.personId, displayName: m.displayName }))
      };
    });
  }

  @httpPost("/preview")
  public async previewPeople(req: express.Request<{}, {}, { personIds?: string[] }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const personIds = req.body?.personIds || [];
      const members = personIds.length ? await this.getPersonDetails(au.churchId, personIds) : [];
      const { eligible, optedOut, noPhone } = this.categorizeRecipients(members);
      return { totalMembers: members.length, eligibleCount: eligible.length, optedOutCount: optedOut.length, noPhoneCount: noPhone.length };
    });
  }

  @httpPost("/send")
  public async sendToGroup(req: express.Request<{}, {}, { groupId?: string; personIds?: string[]; message: string; sendKey?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const { groupId, personIds, message, sendKey } = req.body;
      if ((!groupId && !personIds?.length) || !message) return this.json({ error: "groupId or personIds, and message are required" }, 400);

      // The same press of Send again: answer with the first one, whatever has changed since.
      const earlier = sendKey ? await GroupSendHelper.progress(this.repos, au.churchId, GroupSendHelper.jobId(au.churchId, sendKey)) : null;
      if (earlier) return earlier;

      const config = await this.getProviderConfig(au.churchId);
      if (!config) return this.json({ error: "No texting provider configured" }, 400);

      const members = groupId ? await this.getGroupMemberDetails(au.churchId, groupId, au.jwt) : await this.getPersonDetails(au.churchId, personIds || []);
      const { eligible, optedOut, noPhone } = this.categorizeRecipients(members);

      if (eligible.length === 0) return this.json({ error: "No eligible recipients" }, 400);

      const toRecipient = (m: GroupMemberDetail) => ({ personId: m.personId, address: m.mobilePhone });
      const sent = await GroupSendHelper.queueText(this.repos, {
        churchId: au.churchId,
        senderPersonId: au.personId,
        groupId,
        sendKey,
        message,
        recipients: eligible.map(toRecipient),
        optedOut: optedOut.map(toRecipient),
        skipped: { totalMembers: members.length, noAddressCount: noPhone.length, optedOutCount: optedOut.length }
      });
      if (sent.finished && sent.successCount === 0 && (await GroupSendHelper.outOfCredits(this.repos, au.churchId, sent.jobId))) {
        // Forget the job, so the same message can be sent once there is credit.
        await this.repos.groupSend.delete(au.churchId, sent.jobId);
        return this.json({ error: "insufficient_credits" }, 400);
      }
      return sent;
    });
  }

  // Where a send that went on in the background has got to.
  @httpGet("/send/:jobId")
  public async sendProgress(@requestParam("jobId") jobId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      return (await GroupSendHelper.progress(this.repos, au.churchId, jobId)) || this.json({ error: "Not found" }, 404);
    });
  }

  @httpPost("/sendPerson")
  public async sendToPerson(req: express.Request<{}, {}, { personId: string; phoneNumber: string; message: string; personName?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const { personId, message, personName } = req.body;
      if (!personId || !message) return this.json({ error: "personId and message are required" }, 400);
      // Number comes from the person record, never the request, so this can't text arbitrary phones or opted-out people.
      const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
      const person = (await membershipRepos.person.loadByIds(au.churchId, [personId]))[0];
      if (!person) return this.json({ error: "Person not found" }, 404);
      const phoneNumber: string = (person.mobilePhone || "").trim();
      if (!phoneNumber) return this.json({ error: "Person has no mobile phone" }, 400);
      if (person.smsOptedOut === true || person.smsOptedOut === 1) return this.json({ error: "Person has opted out of text messages" }, 400);

      const config = await this.getProviderConfig(au.churchId);
      if (!config) return this.json({ error: "No texting provider configured" }, 400);

      const provider = getProvider(config.providerName);
      if (provider.capabilities.addSubscriber) {
        const parts = (personName || "").split(" ");
        await provider.addSubscriber(config, phoneNumber, { firstName: parts[0] || "", lastName: parts.slice(1).join(" ") || "" });
      }
      const resolved = message.includes("{{")
        ? MergeFieldHelper.resolve(message, { firstName: person.firstName, lastName: person.lastName, displayName: person.displayName, donorNumber: person.donorNumber }, { name: await this.loadChurchName(au.churchId) }).slice(0, 1600)
        : message;
      const result = await provider.sendMessage(config, phoneNumber, resolved);
      if (!result.success && result.error?.includes("insufficient_credits")) {
        return this.json({ error: "insufficient_credits" }, 400);
      }
      if (!result.success) console.error("❌ Text send failed:", config.providerName, result.error);

      const sentText: SentText = {
        churchId: au.churchId,
        recipientPersonId: personId,
        senderPersonId: au.personId,
        message: resolved,
        recipientCount: 1,
        successCount: result.success ? 1 : 0,
        failCount: result.success ? 0 : 1
      };
      const savedSentText = await this.repos.sentText.save(sentText);

      const log: DeliveryLog = {
        churchId: au.churchId,
        personId,
        contentType: "sentText",
        contentId: savedSentText.id,
        deliveryMethod: "sms",
        deliveryAddress: phoneNumber,
        success: result.success,
        errorMessage: WhatsAppHelper.note(result)
      };
      await this.repos.deliveryLog.save(log);

      if (!result.success) return { recipientCount: 1, successCount: 0, failCount: 1, error: result.error };
      return { recipientCount: 1, successCount: 1, failCount: 0 };
    });
  }

  @httpGet("/sent")
  public async getSentTexts(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const data = await this.repos.sentText.loadByChurchId(au.churchId);
      return this.repos.sentText.convertAllToModel(data);
    });
  }

  @httpGet("/sent/:id/details")
  public async getSentTextDetails(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const row = await this.repos.sentText.loadById(au.churchId, id);
      if (!row) return this.json({ error: "Not found" }, 404);
      const sentText = this.repos.sentText.convertToModel(row);
      const logRows = await this.repos.deliveryLog.loadByContent(au.churchId, "sentText", id);
      const deliveryLogs = this.repos.deliveryLog.convertAllToModel(logRows);
      return { sentText, deliveryLogs };
    });
  }

  // The church's WhatsApp templates, for its settings and for the send dialog.
  @httpGet("/whatsapp/templates")
  public async getWhatsAppTemplates(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const config = await this.getWhatsAppConfig(au.churchId);
      if (!config) return this.json({ error: "WhatsApp is not set up" }, 400);
      const provider = getProvider("whatsapp") as WhatsAppProvider;
      const { starters, starterLanguages: languages } = provider;
      try {
        return { templates: await provider.getTemplates(config), starters, languages };
      } catch (e) {
        console.error("WhatsApp templates failed to load:", (e as Error)?.message);
        return { templates: [], starters, languages, error: "templates_unavailable" };
      }
    });
  }

  // Sends one of the general templates to Meta for review.
  @httpPost("/whatsapp/templates")
  public async createWhatsAppTemplate(req: express.Request<{}, {}, { starter: WhatsAppStarter; language: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const config = await this.getWhatsAppConfig(au.churchId);
      if (!config) return this.json({ error: "WhatsApp is not set up" }, 400);
      const provider = getProvider("whatsapp") as WhatsAppProvider;
      const result = await provider.createStarter(config, req.body?.starter, await this.loadChurchName(au.churchId), req.body?.language);
      if (!result.success) return this.json({ error: result.error }, 400);
      // Without this Meta never posts STOP replies. A failure is shown, since the template itself went through.
      const webhook = await provider.subscribeWebhooks(config);
      return { status: result.status, ...(webhook.success ? {} : { webhookError: webhook.error }) };
    });
  }

  // Whether Meta lets the church's number send yet.
  @httpGet("/whatsapp/number")
  public async getWhatsAppNumber(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const config = await this.getWhatsAppConfig(au.churchId);
      if (!config) return this.json({ error: "WhatsApp is not set up" }, 400);
      try {
        return await (getProvider("whatsapp") as WhatsAppProvider).getNumber(config);
      } catch (e) {
        console.error("WhatsApp number failed to load:", (e as Error)?.message);
        return { error: "number_unavailable" };
      }
    });
  }

  // The PIN goes straight to Meta: it is not stored, and the audit log redacts a field with this name.
  @httpPost("/whatsapp/number/register")
  public async registerWhatsAppNumber(req: express.Request<{}, {}, { pin: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const config = await this.getWhatsAppConfig(au.churchId);
      if (!config) return this.json({ error: "WhatsApp is not set up" }, 400);
      const result = await (getProvider("whatsapp") as WhatsAppProvider).registerNumber(config, req.body?.pin);
      return result.success ? { success: true } : this.json({ error: result.error }, 400);
    });
  }

  private async getWhatsAppConfig(churchId: string) {
    const config = await this.getProviderConfig(churchId);
    return config?.providerName.toLowerCase() === "whatsapp" ? config : null;
  }

  private async whatsAppInbound(churchId: string, body: unknown) {
    const { replies, failures } = WhatsAppHelper.parse(body);
    const { getLocalForms } = await import("@churchapps/texting");
    let optedOut = 0;
    let optedIn = 0;
    for (const { from, text } of replies) {
      // Outside the US people are often saved without the country code: +234 803... as 0803....
      const localForms = from.startsWith("+1") ? [] : getLocalForms(from);
      if (SmsOptOutHelper.isStart(text)) optedIn += await SmsOptOutHelper.optIn(churchId, from, localForms);
      else if (SmsOptOutHelper.isStop(text)) optedOut += await SmsOptOutHelper.optOut(churchId, from, localForms);
    }
    const failed = failures.length ? await WhatsAppHelper.recordFailures(this.repos, churchId, failures) : 0;
    return { optedOut, optedIn, failed };
  }

  private async getProviderConfig(churchId: string): Promise<(TextingProviderConfig & { providerName: string }) | null> {
    return TextingConfigHelper.load(this.repos.textingProvider, churchId);
  }

  private async loadChurchName(churchId: string): Promise<string> {
    try {
      const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
      const churchRow = await membershipRepos.church.load(churchId, churchId);
      return churchRow?.name || "";
    } catch {
      return "";
    }
  }

  private async getGroupMemberDetails(_churchId: string, groupId: string, jwt: string): Promise<GroupMemberDetail[]> {
    const url = Environment.membershipApi + "/groupmembers?groupId=" + groupId;
    const resp = await axios.get<GroupMemberApiRow[]>(url, { headers: { Authorization: "Bearer " + jwt } });
    const members: GroupMemberApiRow[] = resp.data || [];
    return members.map((m) => {
      const displayName: string = m.person?.name?.display || "";
      const parts = displayName.split(" ");
      return {
        personId: m.personId,
        displayName,
        firstName: m.person?.name?.first || parts[0] || "",
        lastName: m.person?.name?.last || parts.slice(1).join(" ") || "",
        mobilePhone: m.person?.contactInfo?.mobilePhone || "",
        optedOut: m.person?.smsOptedOut === true || m.person?.smsOptedOut === 1
      };
    });
  }

  private async getPersonDetails(churchId: string, personIds: string[]): Promise<GroupMemberDetail[]> {
    const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
    const people = await membershipRepos.person.loadByIds(churchId, [...new Set(personIds)]);
    return people.map((p) => ({
      personId: p.id,
      displayName: p.displayName || "",
      firstName: p.firstName || "",
      lastName: p.lastName || "",
      mobilePhone: p.mobilePhone || "",
      optedOut: p.smsOptedOut === true || p.smsOptedOut === 1
    }));
  }

  private categorizeRecipients(members: GroupMemberDetail[]): CategorizedRecipients {
    const eligible: GroupMemberDetail[] = [];
    const optedOut: GroupMemberDetail[] = [];
    const noPhone: GroupMemberDetail[] = [];
    const seen = new Set<string>();

    for (const m of members) {
      if (!m.mobilePhone || m.mobilePhone.trim() === "") noPhone.push(m);
      else if (m.optedOut) optedOut.push(m);
      else {
        // Family members often share a number; text it once. Strip formatting and the US country code so variants match.
        const key = m.mobilePhone.replace(/\D/g, "").replace(/^1(\d{10})$/, "$1");
        if (seen.has(key)) continue;
        seen.add(key);
        eligible.push(m);
      }
    }

    return { eligible, optedOut, noPhone };
  }
}
