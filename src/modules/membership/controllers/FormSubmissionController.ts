import { controller, httpPost, httpGet, requestParam, httpDelete } from "inversify-express-utils";
import express from "express";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { FormSubmission, Answer, Form, Church, Question, MemberPermission, Person } from "../models/index.js";
import { Permissions, Environment, ConversationalFormHelper, UserChurchHelper } from "../helpers/index.js";
import type { FormContact } from "../helpers/index.js";
import { loadGrouped } from "../helpers/loadGrouped.js";
import { WebhookDispatcher } from "../../../shared/webhooks/index.js";
import { AppUrlHelper } from "../../../shared/helpers/AppUrlHelper.js";
import { TransactionalEmailHelper } from "../../../shared/helpers/TransactionalEmailHelper.js";
import { ChurchEmailLimiter } from "../../../shared/helpers/ChurchEmailLimiter.js";
import { CaptchaPass } from "../../../shared/helpers/CaptchaPass.js";
import { FormFileRules, FORM_FILE_QUESTION_TYPE } from "../../../shared/helpers/FormFileRules.js";
import { NotificationService } from "../../../shared/helpers/NotificationService.js";
import { getContentModuleGateway, getMembershipModuleGateway } from "../../../shared/modules/index.js";
import type { VerifiedFormUpload } from "../../../shared/modules/index.js";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import { withDemoChurch } from "../../../shared/infrastructure/demo/ChurchStore.js";

interface GroupResponses {
  form: Form;
  event?: { id: string; title: string; start: Date };
  submissions: FormSubmission[];
}

type FileAnswer = Answer & { uploadToken?: string };
interface UploadUrlBody { formId: string; questionId: string; fileName: string; mimeType: string; size: number; captchaPass?: string }
interface FileUpload { questionId: string; key: string; fileName: string; verified: VerifiedFormUpload }

@controller("/membership/formsubmissions")
export class FormSubmissionController extends MembershipBaseController {
  // Self-scoped: stand-alone forms the signed-in member submitted or an admin assigned to them. Person forms (staff fill those in about someone) are left out by the repo.
  @httpGet("/my")
  public async getMy(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.personId) return this.json([], 401);
      const result: FormSubmission[] = this.repos.formSubmission.convertAllToModel(au.churchId, await this.repos.formSubmission.loadForSubmitter(au.churchId, au.personId));
      if (result.length === 0) return result;
      if (this.include(req, "questions")) {
        const questions = await this.questionsByForm(au.churchId, result.map((s) => s.formId));
        for (const submission of result) submission.questions = questions.get(submission.formId) || [];
      }
      if (this.include(req, "answers")) await this.attachAnswers(au.churchId, result);
      return result;
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const result: FormSubmission = this.repos.formSubmission.convertToModel(au.churchId, await this.repos.formSubmission.load(au.churchId, id));
      if (!result) return this.json({ error: "Form submission not found" }, 404);
      if (!au.checkAccess(Permissions.forms.admin) && !au.checkAccess(Permissions.forms.edit) && !(await this.canViewSubmission(au, result))) return this.json({}, 401);
      if (this.include(req, "form")) await this.appendForm(au.churchId, result);
      if (this.include(req, "questions")) await this.appendQuestions(au.churchId, result);
      if (this.include(req, "answers")) await this.appendAnswers(au.churchId, result);
      return result;
    });
  }

  // Leader-only: answers to the forms linked to this group and to the registration forms of its events.
  @httpGet("/group/:groupId")
  public async getForGroup(@requestParam("groupId") groupId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.leadsGroup(au, groupId)) return this.json([], 401);
      const [linked, registrations] = await Promise.all([
        this.linkedFormResponses(au.churchId, groupId),
        this.eventFormResponses(au.churchId, groupId)
      ]);
      const results = [...linked, ...registrations];
      const submissions = results.flatMap((r) => r.submissions);
      const [questions] = await Promise.all([
        this.questionsByForm(au.churchId, results.map((r) => r.form.id)),
        this.attachAnswers(au.churchId, submissions),
        this.appendPersonNames(au.churchId, submissions)
      ]);
      return results.map((r) => ({ ...r, questions: questions.get(r.form.id) || [] }));
    });
  }

  @httpGet("/")
  public async getAll(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.forms.admin) && !au.checkAccess(Permissions.forms.edit)) return this.json({}, 401);
      else {
        let result = null;
        if (req.query.personId !== undefined) result = await this.repos.formSubmission.loadForContent(au.churchId, "person", req.query.personId.toString());
        else if (req.query.formId !== undefined) result = await this.repos.formSubmission.loadByFormId(au.churchId, req.query.formId.toString());
        else result = await this.repos.formSubmission.loadAll(au.churchId);
        return this.repos.formSubmission.convertAllToModel(au.churchId, result);
      }
    });
  }

  @httpGet("/formId/:formId")
  public async getByFormId(@requestParam("formId") formId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!(await this.formAccess(au, formId, "view"))) return this.json([], 401);
      const { churchId } = au;
      const rows = await this.repos.formSubmission.loadByFormId(churchId, formId);
      const submissions = this.repos.formSubmission.convertAllToModel(churchId, rows);
      if (!submissions.length) return submissions;
      const [formRow, questionRows] = await Promise.all([
        this.repos.form.load(churchId, formId),
        this.repos.question.loadForForm(churchId, formId),
        this.attachAnswers(churchId, submissions),
        this.appendPersonNames(churchId, submissions)
      ]);
      const form = this.repos.form.convertToModel(churchId, formRow);
      const questions = this.repos.question.convertAllToModel(churchId, questionRows);
      for (const submission of submissions) {
        submission.form = form;
        submission.questions = questions;
      }
      return submissions;
    });
  }

  // authz-exempt: open form upload — same gates as save (captcha for signed-out callers, restricted forms, access window, upload rate for anyone outside the church), churchId derived from the loaded form not the request
  @httpPost("/uploadUrl")
  public async uploadUrl(req: express.Request<{}, {}, UploadUrlBody>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const body = req.body || ({} as UploadUrlBody);
      const formAccess = body.formId ? await this.repos.form.access(body.formId) : null;
      const form = formAccess && this.repos.form.convertToModel(formAccess.churchId, formAccess);
      const churchId = form?.churchId;
      if (!form || !churchId) return this.json({ error: "Form not found" }, 404);
      const signedIn = !!au?.id;
      if (!signedIn && !CaptchaPass.verify({ body }, churchId)) return this.json({ error: "Captcha verification required" }, 403);
      if (form.restricted && !((signedIn && au?.churchId === churchId) || (await this.formAccess(au, form.id)))) return this.json({ error: `You're not allowed to submit ${form.name}` }, 401);
      const canManage = au?.churchId === churchId && (await this.formAccess(au, form.id));
      if (!canManage && !this.isWithinAccessWindow(form)) return this.json({ error: `${form.name} is not accepting submissions` }, 400);
      return withDemoChurch(churchId, async () => {
        const questions = this.repos.question.convertAllToModel(churchId, await this.repos.question.loadForForm(churchId, form.id));
        const question = questions.find((q) => q.id === body.questionId);
        if (!question || question.fieldType !== FORM_FILE_QUESTION_TYPE) return this.json({ error: "invalid_question" }, 400);
        const fileName = FormFileRules.safeFileName(body.fileName);
        const typeError = FormFileRules.checkType(fileName, body.mimeType, Number(body.size));
        if (typeError) return this.json({ error: typeError }, 400);
        // Members of the form's church are not counted; everyone else is, signed in or not.
        if (au?.churchId !== churchId && !(await getContentModuleGateway().consumeFormUploadRate(req, form.id))) return this.json({ error: "Too many uploads. Please try again later." }, 429);
        const uploadToken = FormFileRules.newToken();
        const key = FormFileRules.buildKey(churchId, form.id, question.id, uploadToken, fileName);
        if (!key) return this.json({ error: "invalid_file" }, 400);
        try {
          const upload = await getContentModuleGateway().getFormUploadUrl(churchId, key, body.mimeType.toLowerCase(), Number(body.size), req.headers?.origin);
          if (!upload) return this.json({ error: "storage_not_connected" }, 400);
          return { upload, uploadToken, fileName };
        } catch (e) {
          console.error("Form upload link failed:", e);
          return this.json({ error: "storage_provider_error" }, 400);
        }
      });
    });
  }

  // Staff who manage the form open an uploaded file through a link minted on demand (never a public url).
  @httpGet("/:id/files/:questionId/link")
  public async fileLink(@requestParam("id") id: string, @requestParam("questionId") questionId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au?.churchId) return this.json({}, 401);
      const submission = this.repos.formSubmission.convertToModel(au.churchId, await this.repos.formSubmission.load(au.churchId, id));
      if (!submission) return this.json({}, 404);
      if (!au.checkAccess(Permissions.forms.admin) && !(await this.formAccess(au, submission.formId))) return this.json({}, 401);
      try {
        const url = await getContentModuleGateway().getFormFileUrl(au.churchId, id, questionId);
        return url ? { url } : this.json({}, 404);
      } catch (e) {
        console.error("Form file link failed:", e);
        return this.json({ error: "storage_provider_error" }, 400);
      }
    });
  }

  // authz-exempt: open form submission — public forms accept any submitter; restricted forms need a signed-in user of the form's church (or form access), churchId derived from the loaded form not the request
  @httpPost("/")
  public async save(req: express.Request<{}, {}, FormSubmission[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (req.body?.length > 0) {
        // Signed-out submitters can create people and trigger emails, so they must pass the captcha first.
        if (!au?.id) {
          for (const formSubmission of req.body) {
            const formAccess = await this.repos.form.access(formSubmission?.formId);
            if (formAccess && !CaptchaPass.verify({ body: formSubmission }, formAccess.churchId)) return this.json({ error: "Captcha verification required" }, 403);
          }
        }
        const results: (FormSubmission | { error: string })[] = [];
        for (const formSubmission of req.body) {
          delete (formSubmission as { captchaPass?: unknown }).captchaPass;
          const { formId } = formSubmission;

          const formAccess = await this.repos.form.access(formId);
          const form = formAccess && this.repos.form.convertToModel(formAccess.churchId, formAccess);
          const churchId = form?.churchId;

          if (!form || !churchId) {
            results.push({ error: `Form with id ${formId} not found` });
          } else if (form.restricted && !((au?.id && au?.churchId === churchId) || (await this.formAccess(au, formId)))) {
            // Restricted means signed-in people of the form's church may fill it out, not only form managers.
            results.push({ error: `You're not allowed to submit ${form.name}` });
          } else {
            formSubmission.churchId = churchId;
            const canManage = au?.churchId === churchId && (await this.formAccess(au, formId));
            // submittedBy grants the member read access through /my, so only managers may set it to someone else.
            if (!canManage) formSubmission.submittedBy = (au?.churchId === churchId && au?.personId) || null;
            if (!canManage && !this.isWithinAccessWindow(form)) {
              results.push({ error: `${form.name} is not accepting submissions` });
              continue;
            }
            await withDemoChurch(churchId, async () => {
              let existingAnswers: Answer[] = [];
              if (formSubmission.id) {
                const existing = canManage ? await this.repos.formSubmission.load(churchId, formSubmission.id) : null;
                if (!existing || existing.formId !== formId) {
                  results.push({ error: `You're not allowed to edit this submission` });
                  return;
                }
                existingAnswers = await this.repos.answer.loadForFormSubmission(churchId, formSubmission.id);
              }
              if (!canManage && formSubmission.contentType === "person" && formSubmission.contentId !== au?.personId) {
                formSubmission.contentType = null;
                formSubmission.contentId = null;
              }

              const wantsPerson = form.autoCreatePerson === true;
              const wantsFollowUp = !!(form.followUpSubject && form.followUpBody);
              const questions = this.repos.question.convertAllToModel(churchId, await this.repos.question.loadForForm(churchId, formId));
              const questionIds = new Set(questions.map((q) => q.id));
              formSubmission.answers = (formSubmission.answers || []).filter((a) => questionIds.has(a.questionId));
              const existingAnswerIds = existingAnswers.map((a) => a.id);
              formSubmission.answers.forEach((a) => { if (a.id && !existingAnswerIds.includes(a.id)) delete a.id; });
              const fileCheck = await this.checkFileAnswers(churchId, formId, formSubmission, questions, existingAnswers);
              if ("error" in fileCheck) {
                results.push({ error: fileCheck.error });
                return;
              }
              const contact: FormContact = ConversationalFormHelper.extractContact(questions, formSubmission.answers || []);
              let followUpFirstName: string = contact?.firstName;
              // A signed-in submitter is the person, even when someone else shares their email.
              // Managers are excluded: they may be entering a submission on someone's behalf.
              if (wantsPerson && !canManage && !formSubmission.id && au?.personId && au.churchId === churchId && formSubmission.contentType !== "person") {
                formSubmission.contentType = "person";
                formSubmission.contentId = au.personId;
              }
              if (wantsPerson && contact?.email && formSubmission.contentType !== "person") {
                const person = await ConversationalFormHelper.findOrCreatePerson(this.repos, churchId, contact);
                if (person) {
                  formSubmission.contentType = "person";
                  formSubmission.contentId = person.id;
                  followUpFirstName = person.name?.first || contact.firstName;
                }
              }

              // A linked group also shows the form on that group page; only person-creating forms add submitters to it.
              if (wantsPerson && form.groupId && formSubmission.contentType === "person" && formSubmission.contentId) {
                try {
                  await this.addToGroup(churchId, form.groupId, formSubmission.contentId);
                } catch (err) {
                  console.error("Form group auto-add failed (non-fatal):", err);
                }
              }

              const savedSubmissions = await this.repos.formSubmission.save(formSubmission);

              const answerPromises: Promise<Answer>[] = [];
              formSubmission?.answers?.forEach((answer) => {
                answer.churchId = churchId;
                answer.formSubmissionId = savedSubmissions.id;
                answerPromises.push(this.repos.answer.save(answer));
              });
              if (answerPromises.length > 0) {
                await Promise.all(answerPromises);
              }
              await this.saveFileAnswers(churchId, savedSubmissions.id, !!formSubmission.id, fileCheck.uploads);

              results.push(savedSubmissions);
              // Submitters land in workflows via the unified trigger engine, which
              // subscribes to this event (form.submission.created) on the internal bus.
              const submitterName = [contact?.firstName, contact?.lastName].filter(Boolean).join(" ") || contact?.email;
              await WebhookDispatcher.emit(churchId, "form.submission.created", { ...savedSubmissions, formName: form.name, submitterName });

              try {
                await this.sendEmails(formSubmission, questions, form, churchId);
              } catch (err) {
                console.error("Form submission notifications failed (non-fatal):", err);
              }

              if (wantsFollowUp && contact?.email) {
                try {
                  await this.sendFollowUp(churchId, contact.email, followUpFirstName, form.followUpSubject, form.followUpBody, ConversationalFormHelper.answersTable(questions, formSubmission.answers));
                } catch (err) {
                  console.error("Form follow-up email failed (non-fatal):", err);
                }
              }
            });
          }
        }

        return results;
      }

      return { error: "Please check body. formsubmissions is required" };
    });
  }

  // authz-exempt: gated by this.formAccess(au, submission.formId); submission and person both loaded under au.churchId
  @httpPost("/:id/person")
  public async setPerson(@requestParam("id") id: string, req: express.Request<{}, {}, { personId: string | null }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.churchId) return this.json({}, 401);
      const submission = this.repos.formSubmission.convertToModel(au.churchId, await this.repos.formSubmission.load(au.churchId, id));
      if (!submission) return this.json({}, 404);
      if (!(await this.formAccess(au, submission.formId))) return this.json({}, 401);
      const personId = req.body?.personId || null;
      if (personId) {
        if (!(await this.repos.person.load(au.churchId, personId))) return this.json({ error: "Person not found" }, 400);
        await this.repos.formSubmission.setPerson(au.churchId, id, "person", personId, submission.submittedBy, au.personId);
      } else {
        await this.repos.formSubmission.setPerson(au.churchId, id, "form", submission.formId, null, au.personId);
      }
      return this.repos.formSubmission.convertToModel(au.churchId, await this.repos.formSubmission.load(au.churchId, id));
    });
  }

  // Group leaders read answers to forms linked to their group (formAccess "view") and to their group's event registrations.
  private async canViewSubmission(au: AuthenticatedUser, submission: FormSubmission) {
    if (!submission) return false;
    if (await this.formAccess(au, submission.formId, "view")) return true;
    if (submission.contentType !== "event" || !submission.contentId) return false;
    const event = await getContentModuleGateway().loadEvent(au.churchId, submission.contentId);
    return !!event && event.formId === submission.formId && this.leadsGroup(au, event.groupId);
  }

  // Runs before anything is saved. An answer with an upload token must point at a verified object in the church's storage;
  // its value becomes the file name. Without a token, a new submission drops the answer (a file name alone proves nothing)
  // and a manager's edit keeps the stored value.
  private async checkFileAnswers(churchId: string, formId: string, formSubmission: FormSubmission, questions: Question[], existingAnswers: Answer[]): Promise<{ uploads: FileUpload[] } | { error: string }> {
    const fileQuestionIds = new Set(questions.filter((q) => q.fieldType === FORM_FILE_QUESTION_TYPE).map((q) => q.id));
    const uploads: FileUpload[] = [];
    if (fileQuestionIds.size === 0) return { uploads };
    const kept: Answer[] = [];
    for (const answer of (formSubmission.answers || []) as FileAnswer[]) {
      if (!fileQuestionIds.has(answer.questionId)) {
        kept.push(answer);
        continue;
      }
      const token = answer.uploadToken;
      delete answer.uploadToken;
      if (!token) {
        const stored = formSubmission.id ? existingAnswers.find((a) => a.questionId === answer.questionId) : null;
        if (stored) kept.push({ ...answer, id: stored.id, value: stored.value });
        continue;
      }
      const fileName = FormFileRules.safeFileName(answer.value);
      const key = FormFileRules.buildKey(churchId, formId, answer.questionId, token, fileName);
      if (!key) return { error: "invalid_file" };
      const verified = await getContentModuleGateway().verifyFormUpload(churchId, key, fileName);
      if ("error" in verified) return { error: verified.error };
      answer.value = fileName;
      kept.push(answer);
      uploads.push({ questionId: answer.questionId, key, fileName, verified });
    }
    formSubmission.answers = kept;
    return { uploads };
  }

  private async saveFileAnswers(churchId: string, submissionId: string, isEdit: boolean, uploads: FileUpload[]) {
    for (const upload of uploads) {
      if (isEdit) await getContentModuleGateway().deleteFormFiles(churchId, submissionId, upload.questionId);
      await getContentModuleGateway().saveFormFile(churchId, submissionId, upload.key, upload.fileName, upload.verified);
    }
  }

  // Form managers and leaders often can't list people, so name who each submission is about or from.
  private async linkedFormResponses(churchId: string, groupId: string): Promise<GroupResponses[]> {
    const { form, formSubmission } = this.repos;
    const forms = form.convertAllToModel(churchId, await form.loadForGroup(churchId, groupId));
    const submissions = await loadGrouped(
      forms.map((f) => f.id),
      async (ids) => formSubmission.convertAllToModel(churchId, await formSubmission.loadByFormIds(churchId, ids)),
      (s) => s.formId
    );
    return forms.map((f) => ({ form: f, submissions: submissions.get(f.id) || [] }));
  }

  private async eventFormResponses(churchId: string, groupId: string): Promise<GroupResponses[]> {
    const events = await getContentModuleGateway().loadEventsForGroup(churchId, groupId);
    if (!events.length) return [];
    const { form, formSubmission } = this.repos;
    const formRows = await form.loadByIds(churchId, [...new Set(events.map((e) => e.formId))]);
    const forms = new Map(form.convertAllToModel(churchId, formRows).map((f) => [f.id, f]));
    const linked = events.filter((event) => forms.has(event.formId));
    const submissions = await loadGrouped(
      linked.map((e) => e.id),
      async (ids) => formSubmission.convertAllToModel(churchId, await formSubmission.loadForContentIds(churchId, "event", ids)),
      (s) => s.contentId
    );
    return linked.map(({ id, title, start, formId }) => ({
      form: forms.get(formId),
      event: { id, title, start },
      submissions: (submissions.get(id) || []).filter((s) => s.formId === formId)
    }));
  }

  private questionsByForm(churchId: string, formIds: string[]) {
    const { question } = this.repos;
    return loadGrouped(
      formIds,
      async (ids) => question.convertAllToModel(churchId, await question.loadForForms(churchId, ids)),
      (q) => q.formId
    );
  }

  private async attachAnswers(churchId: string, submissions: FormSubmission[]) {
    const { answer } = this.repos;
    const answers = await loadGrouped(
      submissions.map((s) => s.id),
      async (ids) => answer.convertAllToModel(churchId, await answer.loadForFormSubmissions(churchId, ids)),
      (a) => a.formSubmissionId
    );
    for (const submission of submissions) submission.answers = answers.get(submission.id) || [];
  }

  private async appendPersonNames(churchId: string, submissions: FormSubmission[]) {
    const personIdOf = (s: FormSubmission) => (s.contentType === "person" ? s.contentId : s.submittedBy);
    const personIds = Array.from(new Set(submissions.map(personIdOf).filter(Boolean)));
    const people = personIds.length === 0 ? [] : await this.repos.person.loadByIds(churchId, personIds);
    const names = new Map(people.filter((p) => !p.removed).map((p) => [p.id, p.displayName]));
    submissions.forEach((s) => { s.personName = names.get(personIdOf(s)) || null; });
  }

  private isWithinAccessWindow(form: Form) {
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    // A day of slack either side: the window is set as calendar dates in the church's local time.
    if (form.accessStartTime && now < new Date(form.accessStartTime).getTime() - day) return false;
    if (form.accessEndTime && now > new Date(form.accessEndTime).getTime() + 2 * day) return false;
    return true;
  }

  private async addToGroup(churchId: string, groupId: string, personId: string) {
    const existing = await this.repos.groupMember.loadForGroup(churchId, groupId);
    if (existing?.some((gm) => gm.personId === personId)) return;
    const saved = await this.repos.groupMember.save({ churchId, groupId, personId, leader: false });
    await UserChurchHelper.createForGroupMember(churchId, personId);
    await this.repos.groupMemberHistory.log(churchId, groupId, personId, "joined");
    await WebhookDispatcher.emit(churchId, "group.member.added", saved);
  }

  private async sendEmails(formSubmission: FormSubmission, questions: Question[], form: Form, churchId: string) {
    // send email to form members that have emailNotification set to true
    const memberPermissions = await this.repos.memberPermission.loadByEmailNotification(churchId, "form", form.id, true);
    const church: Church = await this.repos.church.loadById(churchId);
    if (memberPermissions?.length > 0) {
      const ids = memberPermissions.map((mp: MemberPermission) => mp.memberId);
      if (ids?.length > 0) {
        // Removed people keep their memberPermissions row but no longer show in the form's Members list.
        const people = (await this.repos.person.loadByIds(formSubmission.churchId, ids)).filter((p) => !p.removed);
        if (people?.length > 0) {
          const contentRows: string[] = [];
          questions.forEach((q) => {
            (formSubmission.answers || []).forEach((a) => {
              if (q.id === a.questionId) {
                contentRows.push("<tr><th style=\"font-size: 16px\" width=\"30%\">" + this.escapeHtml(q.title) + "</th><td style=\"font-size: 15px\">" + this.escapeHtml(a.value) + "</td></tr>");
              }
            });
          });

          const contents = "<table role=\"presentation\" style=\"text-align: left;\" cellspacing=\"8\" width=\"80%\"><tablebody>" + contentRows.join(" ") + "</tablebody></table>";
          const promises: Promise<unknown>[] = [];
          people.forEach((p: Person) => {
            if (p.email) promises.push(TransactionalEmailHelper.sendTransactional(TransactionalEmailHelper.fromAddress(church.name), p.email, church.name, Environment.b1AdminRoot, "New Submissions for " + form.name, contents));
          });
          promises.push(this.sendNotifications(churchId, form, people.map((p: Person) => p.id)));
          await Promise.all(promises);
        }
      }
    }
  }

  private async sendFollowUp(churchId: string, email: string, firstName: string, subject: string, body: string, answersHtml: string) {
    const reserved = await ChurchEmailLimiter.reserve(churchId, "formFollowUp", [{ address: email }]);
    if (!reserved) return;
    const church: Church = await this.repos.church.loadById(churchId);
    const tokens = { firstName: this.escapeHtml(firstName), churchName: this.escapeHtml(church?.name) };
    const resolvedSubject = ConversationalFormHelper.applyTokens(subject, tokens);
    const resolvedBody = ConversationalFormHelper.applyTokens(body, { ...tokens, answers: answersHtml });
    const appUrl = church?.subDomain ? AppUrlHelper.b1AppUrl(church.subDomain) : Environment.b1AdminRoot;
    const supportContact = await getMembershipModuleGateway().loadSetting(churchId, "supportContact").catch((): null => null);
    try {
      await TransactionalEmailHelper.sendTransactional(TransactionalEmailHelper.fromAddress(church?.name), email, church?.name, appUrl, resolvedSubject, resolvedBody, "ChurchEmailTemplate.html", TransactionalEmailHelper.replyAddress(supportContact));
      await ChurchEmailLimiter.settle(churchId, reserved[0], true);
    } catch (err) {
      await ChurchEmailLimiter.settle(churchId, reserved[0], false, (err as { message?: string } | undefined)?.message || "Send failed");
      throw err;
    }
  }

  private async sendNotifications(churchId: string, form: Form, peopleIds: string[]) {
    // In-process: submissions can be anonymous, and /notifications/ping requires messaging admin.
    return NotificationService.createNotifications(peopleIds, churchId, "form", form.id, "New Form Submission: " + form.name);
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.forms.admin) && !au.checkAccess(Permissions.forms.edit)) return this.json({}, 401);
      else {
        await getContentModuleGateway().deleteFormFiles(au.churchId, id);
        await this.repos.answer.deleteForSubmission(au.churchId, id);
        await new Promise((resolve) => setTimeout(resolve, 500)); // I think it takes a split second for the FK restraints to see the answers were deleted sometimes and the delete below fails.
        await this.repos.formSubmission.delete(au.churchId, id);
        return this.json({});
      }
    });
  }

  private async appendForm(churchId: string, formSubmission: FormSubmission) {
    const data = await this.repos.form.load(churchId, formSubmission.formId);
    formSubmission.form = this.repos.form.convertToModel(churchId, data);
    return formSubmission;
  }

  private async appendQuestions(churchId: string, formSubmission: FormSubmission) {
    const data = await this.repos.question.loadForForm(churchId, formSubmission.formId);
    formSubmission.questions = this.repos.question.convertAllToModel(churchId, data);
    return formSubmission;
  }

  private async appendAnswers(churchId: string, formSubmission: FormSubmission) {
    const data = await this.repos.answer.loadForFormSubmission(churchId, formSubmission.id);
    formSubmission.answers = this.repos.answer.convertAllToModel(churchId, data);
    return formSubmission;
  }

  private escapeHtml(value: unknown): string {
    if (value === null || value === undefined) return "";
    return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
}
