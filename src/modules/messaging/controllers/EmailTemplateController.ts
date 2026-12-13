import { controller, httpGet, httpPost, httpDelete, requestParam } from "inversify-express-utils";
import express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import { MessagingBaseController } from "./MessagingBaseController.js";
import { EmailTemplate } from "../models/index.js";
import { MergeFieldHelper } from "../helpers/MergeFieldHelper.js";
import { Environment } from "../../../shared/helpers/Environment.js";
import { TransactionalEmailHelper } from "../../../shared/helpers/TransactionalEmailHelper.js";
import { ChurchEmailLimiter } from "../../../shared/helpers/ChurchEmailLimiter.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";
import { RepoManager } from "../../../shared/infrastructure/RepoManager.js";
import { AppUrlHelper } from "../../../shared/helpers/AppUrlHelper.js";
import type { MembershipRepos } from "../helpers/ForeignRepos.js";

const DAY_MS = 24 * 60 * 60 * 1000;

interface GroupMemberEmailDetail {
  personId: string;
  firstName: string;
  lastName: string;
  displayName: string;
  email: string;
}

@controller("/messaging/emailTemplates")
export class EmailTemplateController extends MessagingBaseController {

  @httpGet("/")
  public async getAll(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const rows = await this.repos.emailTemplate.loadByChurchId(au.churchId);
      return this.repos.emailTemplate.convertAllToModel(rows);
    });
  }

  @httpGet("/mergeFields")
  public async getMergeFields(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (_au) => {
      return MergeFieldHelper.availableFields;
    });
  }

  @httpGet("/sendStatus")
  public async sendStatus(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      // Workflow managers read it too, so the Send Email action can warn when mail won't go out.
      if (!au.checkAccess(Permissions.groupMembers.edit) && !au.checkAccess(Permissions.tasks.admin)) return this.json({}, 401);
      const status = await ChurchEmailLimiter.status(au.churchId);
      const requested = !status.approved && (await this.repos.deliveryLog.countByMethodSince(au.churchId, "emailApprovalRequest", new Date(Date.now() - 7 * DAY_MS))) > 0;
      return { ...status, requested };
    });
  }

  // Asks the ChurchApps team to approve group email; at most one notice per church per week.
  @httpPost("/requestApproval")
  public async requestApproval(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.groupMembers.edit)) return this.json({}, 401);
      if ((await ChurchEmailLimiter.status(au.churchId)).approved) return { requested: false, approved: true };
      if ((await this.repos.deliveryLog.countByMethodSince(au.churchId, "emailApprovalRequest", new Date(Date.now() - 7 * DAY_MS))) > 0) return { requested: true };
      const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
      const church = await membershipRepos.church.loadById(au.churchId);
      // API-key principals carry no name or email, so look the user up.
      const viaApiKey = !au.jwt && !!au.id;
      const requester = (!au.email && au.id) ? (await membershipRepos.user.load(au.id)) || au : au;
      const esc = (v: string) => (v || "").replace(/[&<>"]/g, (c) => "&#" + c.charCodeAt(0) + ";");
      const body = "<p><strong>" + esc(church?.name) + "</strong> (" + esc(au.churchId) + ") is asking to send group email.</p>"
        + "<p>Requested by " + esc(requester.firstName + " " + requester.lastName) + " &lt;" + esc(requester.email) + "&gt;" + (viaApiKey ? " (via API key)" : "") + ". Registered " + esc(String(church?.registrationDate || "")) + ", located in " + esc([church?.city, church?.state, church?.country].filter(Boolean).join(", ")) + ".</p>"
        + "<p>Approve it under Server Admin &gt; Churches.</p>";
      await TransactionalEmailHelper.sendTransactional(Environment.supportEmail, Environment.supportEmail, "B1.church", Environment.b1AdminRoot ?? "", "Group email approval request: " + (church?.name || au.churchId), body);
      await this.repos.deliveryLog.save({ churchId: au.churchId, contentType: "emailApproval", deliveryMethod: "emailApprovalRequest", deliveryAddress: requester.email, success: true });
      return { requested: true };
    });
  }

  @httpGet("/preview/:groupId")
  public async previewGroup(@requestParam("groupId") groupId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.groupMembers.edit)) return this.json({}, 401);
      const members = await this.getGroupMemberEmailDetails(au.churchId, groupId);
      const eligible = members.filter(m => m.email && m.email.trim() !== "");
      const noEmail = members.filter(m => !m.email || m.email.trim() === "");
      return {
        totalMembers: members.length,
        eligibleCount: eligible.length,
        noEmailCount: noEmail.length
      };
    });
  }

  @httpPost("/preview")
  public async previewPeople(req: express.Request<{}, {}, { personIds?: string[] }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.groupMembers.edit)) return this.json({}, 401);
      const personIds = req.body?.personIds || [];
      const members = personIds.length ? await this.getPersonEmailDetails(au.churchId, personIds) : [];
      const eligibleCount = members.filter(m => m.email && m.email.trim() !== "").length;
      return { totalMembers: members.length, eligibleCount, noEmailCount: members.length - eligibleCount };
    });
  }

  @httpGet("/:id")
  public async getOne(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const row = await this.repos.emailTemplate.loadById(au.churchId, id);
      if (!row) return this.json({ error: "Not found" }, 404);
      return this.repos.emailTemplate.convertToModel(row);
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, EmailTemplate[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.groupMembers.edit)) return this.json({}, 401);
      if (!Array.isArray(req.body)) return this.json({ error: "Expected an array of email templates" }, 400);
      const saved = await Promise.all(
        req.body.map(async (template) => {
          template.churchId = au.churchId;
          return this.repos.emailTemplate.save(template);
        })
      );
      return this.repos.emailTemplate.convertAllToModel(saved);
    });
  }

  @httpPost("/send")
  public async send(req: express.Request<{}, {}, { subject: string; htmlContent: string; groupId?: string; personIds?: string[]; sendCopy?: boolean }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.groupMembers.edit)) return this.json({}, 401);
      const { subject, htmlContent, groupId, personIds, sendCopy } = req.body;
      if (!subject || !htmlContent) return this.json({ error: "subject and htmlContent are required" }, 400);
      if (!groupId && (!personIds || personIds.length === 0)) return this.json({ error: "groupId or personIds is required" }, 400);

      let churchName = "";
      let appUrl = "";
      let logoUrl: string | undefined;
      try {
        const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
        const churchRow = await membershipRepos.church.load(au.churchId, au.churchId);
        churchName = churchRow?.name || "";
        if (churchRow?.subDomain) appUrl = AppUrlHelper.b1AppUrl(churchRow.subDomain);
        const settings: { value?: string }[] = await membershipRepos.setting.loadMulipleChurches(["logoLight"], [au.churchId]);
        logoUrl = TransactionalEmailHelper.logoUrl(settings?.[0]?.value);
      } catch { /* church name, site and logo are optional */ }
      const church = { name: churchName };

      let members: GroupMemberEmailDetail[];
      if (groupId) {
        members = await this.getGroupMemberEmailDetails(au.churchId, groupId);
      } else {
        members = await this.getPersonEmailDetails(au.churchId, personIds);
      }

      const eligible = members.filter(m => m.email && m.email.trim() !== "");
      if (eligible.length === 0) return this.json({ error: "No eligible recipients with email addresses" }, 400);
      const status = await ChurchEmailLimiter.status(au.churchId);
      if (!status.approved) return this.json({ error: "Group email hasn't been turned on for this church yet.", code: "emailNotApproved" }, 403);
      if (status.paused) return this.json({ error: "Group email is paused for this church because recent messages bounced or were reported as spam. Contact support.", code: "emailPaused" }, 429);
      const reserved = await ChurchEmailLimiter.reserve(au.churchId, "email", eligible.map((m) => ({ address: m.email, personId: m.personId })));
      if (!reserved) return this.json({ error: "This church can't send that many emails right now. Sending limits grow as your church builds a sending history. Contact support if you need more." }, 429);

      let successCount = 0;
      let failCount = 0;
      const from = TransactionalEmailHelper.fromAddress(churchName);
      const replyTo = au.email || undefined;

      for (let i = 0; i < eligible.length; i++) {
        const member = eligible[i];
        const person = { firstName: member.firstName, lastName: member.lastName, displayName: member.displayName, email: member.email };
        const resolvedSubject = MergeFieldHelper.resolve(subject, person, church);
        const resolvedBody = MergeFieldHelper.resolve(htmlContent, person, church, undefined, { html: true });

        try {
          await TransactionalEmailHelper.sendTransactional(from, member.email, churchName || "B1", appUrl, resolvedSubject, resolvedBody, "ChurchEmailTemplate.html", replyTo, logoUrl);
          successCount++;
          await ChurchEmailLimiter.settle(au.churchId, reserved[i], true);
        } catch (err) {
          failCount++;
          await ChurchEmailLimiter.settle(au.churchId, reserved[i], false, (err as Error)?.message || "Send failed");
        }
      }

      const copySent = sendCopy && successCount > 0 ? await this.sendCopyToSender(au, subject, htmlContent, church, from, logoUrl) : undefined;

      const noEmailCount = members.length - eligible.length;
      return {
        totalMembers: members.length,
        recipientCount: eligible.length,
        successCount,
        failCount,
        noEmailCount,
        copySent
      };
    });
  }

  @httpDelete("/:churchId/:id")
  public async delete(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.groupMembers.edit)) return this.json({}, 401);
      await this.repos.emailTemplate.delete(au.churchId, id);
      return this.json({});
    });
  }

  // The copy goes through the same limiter as the send, with merge fields filled in for the sender.
  private async sendCopyToSender(au: AuthenticatedUser, subject: string, htmlContent: string, church: { name: string }, from: string, logoUrl?: string): Promise<boolean> {
    if (!au.email) return false;
    const reserved = await ChurchEmailLimiter.reserve(au.churchId, "email", [{ address: au.email, personId: au.personId }]);
    if (!reserved) return false;
    const sender = { firstName: au.firstName || "", lastName: au.lastName || "", displayName: [au.firstName, au.lastName].filter(Boolean).join(" "), email: au.email };
    try {
      await TransactionalEmailHelper.sendTransactional(from, au.email, church.name || "B1", "", MergeFieldHelper.resolve(subject, sender, church), MergeFieldHelper.resolve(htmlContent, sender, church, undefined, { html: true }), "ChurchEmailTemplate.html", undefined, logoUrl);
      await ChurchEmailLimiter.settle(au.churchId, reserved[0], true);
      return true;
    } catch (err) {
      await ChurchEmailLimiter.settle(au.churchId, reserved[0], false, (err as Error)?.message || "Send failed");
      return false;
    }
  }

  private async getGroupMemberEmailDetails(churchId: string, groupId: string): Promise<GroupMemberEmailDetail[]> {
    const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
    const members = await membershipRepos.groupMember.loadForGroup(churchId, groupId);
    const personIds = members.map((m) => m.personId).filter(Boolean);
    if (!personIds.length) return [];
    const people = await membershipRepos.person.loadByIds(churchId, personIds);
    return people.map((p) => ({
      personId: p.id,
      firstName: p.firstName || "",
      lastName: p.lastName || "",
      displayName: p.displayName || "",
      email: p.email || ""
    }));
  }

  private async getPersonEmailDetails(churchId: string, personIds: string[]): Promise<GroupMemberEmailDetail[]> {
    const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
    const people = await membershipRepos.person.loadByIds(churchId, personIds);
    return people.map((p) => ({
      personId: p.id,
      firstName: p.firstName || "",
      lastName: p.lastName || "",
      displayName: p.displayName || "",
      email: p.email || ""
    }));
  }
}
