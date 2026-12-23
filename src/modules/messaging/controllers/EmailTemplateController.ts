import { controller, httpGet, httpPost, httpDelete, requestParam } from "inversify-express-utils";
import express from "express";
import { MessagingBaseController } from "./MessagingBaseController.js";
import { EmailTemplate } from "../models/index.js";
import { MergeFieldHelper } from "../helpers/MergeFieldHelper.js";
import { Environment } from "../../../shared/helpers/Environment.js";
import { TransactionalEmailHelper } from "../../../shared/helpers/TransactionalEmailHelper.js";
import { ChurchEmailLimiter } from "../../../shared/helpers/ChurchEmailLimiter.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";
import { RepoManager } from "../../../shared/infrastructure/RepoManager.js";
import { GroupEmailOptOutHelper } from "../helpers/GroupEmailOptOutHelper.js";
import { GroupSendHelper } from "../helpers/GroupSendHelper.js";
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
      return this.countRecipients(au.churchId, members);
    });
  }

  @httpPost("/preview")
  public async previewPeople(req: express.Request<{}, {}, { personIds?: string[] }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.groupMembers.edit)) return this.json({}, 401);
      const personIds = req.body?.personIds || [];
      const members = personIds.length ? await this.getPersonEmailDetails(au.churchId, personIds) : [];
      return this.countRecipients(au.churchId, members);
    });
  }

  // Where a send that went on in the background has got to.
  @httpGet("/send/:jobId")
  public async sendProgress(@requestParam("jobId") jobId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.groupMembers.edit)) return this.json({}, 401);
      return (await GroupSendHelper.progress(this.repos, au.churchId, jobId)) || this.json({ error: "Not found" }, 404);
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
  public async send(req: express.Request<{}, {}, { subject: string; htmlContent: string; groupId?: string; personIds?: string[]; sendCopy?: boolean; sendKey?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.groupMembers.edit)) return this.json({}, 401);
      const { subject, htmlContent, groupId, personIds, sendCopy, sendKey } = req.body;
      if (!subject || !htmlContent) return this.json({ error: "subject and htmlContent are required" }, 400);
      if (!groupId && (!personIds || personIds.length === 0)) return this.json({ error: "groupId or personIds is required" }, 400);

      // The same press of Send again: answer with the first one, whatever has changed since.
      const earlier = sendKey ? await GroupSendHelper.progress(this.repos, au.churchId, GroupSendHelper.jobId(au.churchId, sendKey)) : null;
      if (earlier) return earlier;

      const members = groupId ? await this.getGroupMemberEmailDetails(au.churchId, groupId) : await this.getPersonEmailDetails(au.churchId, personIds);
      const { eligible, optedOut, noEmail } = await this.categorizeRecipients(au.churchId, members);
      if (eligible.length === 0) return this.json({ error: optedOut.length ? "Everyone with an email address has unsubscribed from group email" : "No eligible recipients with email addresses" }, 400);
      const status = await ChurchEmailLimiter.status(au.churchId);
      if (!status.approved) return this.json({ error: "Group email hasn't been turned on for this church yet.", code: "emailNotApproved" }, 403);
      if (status.paused) return this.json({ error: "Group email is paused for this church because recent messages bounced or were reported as spam. Contact support.", code: "emailPaused" }, 429);

      const sent = await GroupSendHelper.queueEmail(this.repos, {
        churchId: au.churchId,
        senderPersonId: au.personId,
        groupId,
        sendKey,
        subject,
        html: htmlContent,
        replyTo: au.email || undefined,
        copyTo: sendCopy && au.email ? { personId: au.personId, email: au.email, firstName: au.firstName, lastName: au.lastName } : undefined,
        recipients: eligible.map((m) => ({ personId: m.personId, address: m.email })),
        skipped: { totalMembers: members.length, noAddressCount: noEmail.length, optedOutCount: optedOut.length }
      });
      return sent || this.json({ error: "This church can't send that many emails right now. Sending limits grow as your church builds a sending history. Contact support if you need more." }, 429);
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

  private async categorizeRecipients(churchId: string, members: GroupMemberEmailDetail[]) {
    const optedOutIds = await GroupEmailOptOutHelper.loadOptedOut(this.repos, churchId);
    const withEmail = members.filter((m) => m.email.trim() !== "");
    return {
      eligible: withEmail.filter((m) => !optedOutIds.has(m.personId)),
      optedOut: withEmail.filter((m) => optedOutIds.has(m.personId)),
      noEmail: members.filter((m) => m.email.trim() === "")
    };
  }

  private async countRecipients(churchId: string, members: GroupMemberEmailDetail[]) {
    const { eligible, optedOut, noEmail } = await this.categorizeRecipients(churchId, members);
    return { totalMembers: members.length, eligibleCount: eligible.length, optedOutCount: optedOut.length, noEmailCount: noEmail.length };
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
