import { controller, httpPost, httpGet, requestParam, httpDelete } from "inversify-express-utils";
import express from "express";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { Form, MemberPermission } from "../models/index.js";
import { Permissions } from "../helpers/index.js";

@controller("/membership/forms")
export class FormController extends MembershipBaseController {
  @httpGet("/archived")
  public async getArchived(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const contentType = (req.query?.contentType as string) || null;
      if (au.checkAccess(Permissions.forms.admin)) {
        const all = await this.repos.form.convertAllToModel(au.churchId, await this.repos.form.loadAllArchived(au.churchId));
        return contentType ? all.filter((f) => f.contentType !== "form") : all;
      } else {
        const memberForms = await this.repos.form.convertAllToModel(au.churchId, await this.repos.form.loadMemberArchivedForms(au.churchId, au.personId));
        const filteredMember = contentType ? memberForms.filter((f) => f.contentType !== "form") : memberForms;
        const nonMemberForms = au.checkAccess(Permissions.forms.edit)
          ? await this.repos.form.convertAllToModel(au.churchId, await this.repos.form.loadNonMemberArchivedForms(au.churchId))
          : [];
        return [...filteredMember, ...nonMemberForms];
      }
    });
  }

  @httpGet("/standalone/:id")
  public async getStandAlone(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      // authz-exempt: churchId identifies the embeddable public form's owner church
      const churchId = req?.query?.churchId?.toString();
      if (!churchId) return this.json({ error: "churchId is required" }, 400);
      const form = this.repos.form.convertToModel("", await this.repos.form.loadStandalone(churchId, id));
      if (!form) return this.json({}, 404);
      if (form.contentType !== "form" || (!au.id && form.restricted)) return this.json({ restricted: true }, 401);
      else return form;
    });
  }

  // Forms linked to a group, for its group page. Members see the open ones to fill out; leaders also see closed ones.
  // No submission data here — leaders read answers through /formsubmissions/group/:groupId.
  @httpGet("/group/:groupId")
  public async getForGroup(@requestParam("groupId") groupId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      // Forms admins already see every form, so they get the leader's view (open and closed).
      const canSeeAll = this.leadsGroup(au, groupId) || au.checkAccess(Permissions.forms.admin);
      if (!canSeeAll && !au.groupIds?.includes(groupId)) return this.json([], 401);
      const forms: Form[] = this.repos.form.convertAllToModel(au.churchId, await this.repos.form.loadForGroup(au.churchId, groupId));
      return forms
        .filter((f) => f.contentType === "form")
        .map((f) => ({ id: f.id, name: f.name, description: f.description, open: this.isOpen(f) }))
        .filter((f) => canSeeAll || f.open);
    });
  }

  private isOpen(form: Form) {
    const now = Date.now();
    if (form.accessStartTime && now < new Date(form.accessStartTime).getTime()) return false;
    // accessEndTime is a calendar date; keep the form open through that whole day.
    if (form.accessEndTime && now > new Date(form.accessEndTime).getTime() + 24 * 60 * 60 * 1000) return false;
    return true;
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!(await this.formAccess(au, id, "view"))) return this.json({}, 401);
      else return await this.repos.form.convertToModel(au.churchId, await this.repos.form.load(au.churchId, id));
    });
  }

  @httpGet("/")
  public async getAll(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const contentType = (req.query?.contentType as string) || null;
      if (au.checkAccess(Permissions.forms.admin)) {
        const all = await this.repos.form.convertAllToModel(au.churchId, await this.repos.form.loadAll(au.churchId));
        return contentType ? all.filter((f) => f.contentType !== "form") : all;
      } else {
        const memberForms = await this.repos.form.convertAllToModel(au.churchId, await this.repos.form.loadMemberForms(au.churchId, au.personId));
        const filteredMember = contentType ? memberForms.filter((f) => f.contentType !== "form") : memberForms;
        const nonMemberForms = au.checkAccess(Permissions.forms.edit) ? await this.repos.form.convertAllToModel(au.churchId, await this.repos.form.loadNonMemberForms(au.churchId)) : [];
        return [...filteredMember, ...nonMemberForms];
      }
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, Form[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const formPromises: Promise<Form>[] = [];
      const newStandAloneFormPromises: Promise<Form>[] = [];
      const memberPermissionPromises: Promise<MemberPermission>[] = [];
      if (req.body.length === 0) return res.status(400).send("Request body cannot be empty array!");
      for (const form of req.body) {
        const allowed = (!form.id && (au.checkAccess(Permissions.forms.admin) || au.checkAccess(Permissions.forms.edit))) || (form.id && await this.formAccess(au, form.id));
        if (!allowed) return this.json({}, 401);
      }
      for (const form of req.body) {
        form.churchId = au.churchId;
        if (!form.id && form.contentType === "form") newStandAloneFormPromises.push(this.repos.form.save(form));
        else formPromises.push(this.repos.form.save(form));
      }
      const formResult = await this.repos.form.convertAllToModel(au.churchId, await Promise.all(formPromises));
      const newStandAloneFormResult = await this.repos.form.convertAllToModel(au.churchId, await Promise.all(newStandAloneFormPromises));
      newStandAloneFormResult.forEach((form) => {
        const memberPermission = {
          churchId: au.churchId,
          memberId: au.personId,
          contentType: form.contentType,
          contentId: form.id,
          action: "admin"
        };
        memberPermissionPromises.push(this.repos.memberPermission.save(memberPermission));
      });
      await Promise.all(memberPermissionPromises);
      return [...formResult, ...newStandAloneFormResult];
    });
  }

  // authz-exempt: gated by this.formAccess(au, id) — enforces forms.admin/edit or per-member form permission
  @httpPost("/duplicate/:id")
  public async duplicate(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!await this.formAccess(au, id)) return this.json({}, 401);
      const form = await this.repos.form.load(au.churchId, id);
      if (!form) return this.json({}, 404);
      // Convert to models first - loadForForm returns raw rows whose choices are still
      // JSON strings, and re-saving those would encode them a second time.
      const questions = this.repos.question.convertAllToModel(au.churchId, await this.repos.question.loadForForm(au.churchId, id));
      const savedForm = await this.repos.form.save({ ...form, id: undefined, name: form.name + " (Copy)", archived: false });
      const newIds: Record<string, string> = {};
      for (const q of questions) {
        const showIf = q.showIf?.questionId ? { ...q.showIf, questionId: newIds[q.showIf.questionId] } : null;
        const saved = await this.repos.question.save({ ...q, id: undefined, formId: savedForm.id, showIf });
        newIds[q.id] = saved.id;
      }
      return savedForm;
    });
  }

  // authz-exempt: gated by this.formAccess(au, id) — enforces forms.admin/edit or per-member form permission
  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!(await this.formAccess(au, id))) return this.json({}, 401);
      else {
        await this.repos.form.delete(au.churchId, id);
        return this.json({});
      }
    });
  }
}
