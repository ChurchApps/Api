import { controller, httpPost, httpGet, requestParam, httpDelete } from "inversify-express-utils";
import express from "express";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { Question } from "../models/index.js";
import { AuthenticatedUser } from "@churchapps/apihelper";

@controller("/membership/questions")
export class QuestionController extends MembershipBaseController {
  @httpGet("/sort/:id/up")
  public async moveQuestionUp(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const question = await this.repos.question.load(au.churchId, id);
      const formId = question?.formId || null;
      if (!(await this.formAccess(au, formId))) return this.json({}, 401);
      await this.repos.question.moveQuestionUp(au.churchId, id);
      return this.json({});
    });
  }

  @httpGet("/sort/:id/down")
  public async moveQuestionDown(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const question = await this.repos.question.load(au.churchId, id);
      const formId = question?.formId || null;
      if (!(await this.formAccess(au, formId))) return this.json({}, 401);
      await this.repos.question.moveQuestionDown(au.churchId, id);
      return this.json({});
    });
  }

  @httpGet("/unrestricted")
  public async getUnrestricted(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (_au) => {
      const formId = req?.query?.formId?.toString() || null;
      if (!formId) return this.json({}, 401);
      else return this.repos.question.convertAllToModel("", await this.repos.question.loadForUnrestrictedForm(formId));
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      // Access follows the form the question is really on, whatever form the request names.
      const question = await this.repos.question.load(au.churchId, id);
      const formId = question?.formId || req?.query?.formId?.toString() || null;
      if (!(await this.formAccess(au, formId, "view"))) return this.json({}, 401);
      return this.repos.question.convertToModel(au.churchId, question);
    });
  }

  @httpGet("/")
  public async getAll(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const formId = req?.query?.formId?.toString() || null;
      if (!(await this.formAccess(au, formId, "view")) && !(await this.canFillForm(au, formId))) return this.json({}, 401);
      else return this.repos.question.convertAllToModel(au.churchId, await this.repos.question.loadForForm(au.churchId, formId));
    });
  }

  // Anyone signed in to the church can load the questions of its stand-alone forms to fill one out (restricted forms included).
  private async canFillForm(au: AuthenticatedUser, formId: string | null) {
    if (!formId || !au?.id || !au?.churchId) return false;
    const form = await this.repos.form.load(au.churchId, formId);
    return !!form && form.contentType === "form" && !form.removed;
  }

  // authz-exempt: gated by this.formAccess(au, question.formId) — only form admins/editors may add questions; churchId forced to au.churchId
  @httpPost("/")
  public async save(req: express.Request<{}, {}, Question[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const promises: Promise<Question>[] = [];
      const questions = req.body;
      for (let i = 0; i < questions.length; i++) {
        const question = questions[i];
        if (question.id) {
          const existing = await this.repos.question.load(au.churchId, question.id);
          if (!existing || !(await this.formAccess(au, existing.formId))) continue;
        }
        if (await this.formAccess(au, question.formId)) {
          const availableQuestions = await this.repos.question.loadForForm(au.churchId, question.formId);
          // Math.max applies ToNumber to each argument, so Number() here keeps the same result.
          const maxValue = Math.max(...availableQuestions.map((q) => Number(q.sort)));
          const addBy = i + 1;
          const sort = availableQuestions.length > 0 ? maxValue + addBy : 1;
          question.churchId = au.churchId;
          question.sort = question.sort ? question.sort : sort.toString();
          promises.push(this.repos.question.save(question));
        }
      }
      const result = await Promise.all(promises);
      return this.repos.question.convertAllToModel(au.churchId, result);
    });
  }

  // authz-exempt: gated by this.formAccess(au, formId) — only form admins/editors may delete questions; delete scoped to au.churchId
  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const question = await this.repos.question.load(au.churchId, id);
      if (!question || !(await this.formAccess(au, question.formId))) return this.json({}, 401);
      else {
        await this.repos.question.delete(au.churchId, id);
        return this.json({});
      }
    });
  }
}
