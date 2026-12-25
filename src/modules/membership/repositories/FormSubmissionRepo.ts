import { injectable } from "inversify";
import { sql } from "kysely";
import { getDb } from "../db/index.js";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { FormSubmission } from "../models/index.js";
import { DateHelper } from "../helpers/index.js";

// A formSubmissions row; loadForSubmitter also joins the form name.
type FormSubmissionRow = FormSubmission & { formName?: string };

@injectable()
export class FormSubmissionRepo {
  public async save(model: FormSubmission) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(formSubmission: FormSubmission): Promise<FormSubmission> {
    formSubmission.id = UniqueIdHelper.shortId();
    const submissionDate = DateHelper.toMysqlDate(formSubmission.submissionDate);
    const revisionDate = DateHelper.toMysqlDate(formSubmission.revisionDate);
    await getDb().insertInto("formSubmissions").values({
      id: formSubmission.id,
      churchId: formSubmission.churchId,
      formId: formSubmission.formId,
      contentType: formSubmission.contentType,
      contentId: formSubmission.contentId,
      submissionDate: sql<Date>`${submissionDate}`,
      submittedBy: formSubmission.submittedBy,
      revisionDate: sql<Date>`${revisionDate}`,
      revisedBy: formSubmission.revisedBy
    }).execute();
    return formSubmission;
  }

  private async update(formSubmission: FormSubmission): Promise<FormSubmission> {
    await getDb().updateTable("formSubmissions").set({
      contentId: formSubmission.contentId,
      revisedBy: formSubmission.revisedBy,
      revisionDate: sql<Date>`NOW()`
    }).where("id", "=", formSubmission.id).where("churchId", "=", formSubmission.churchId).execute();
    return formSubmission;
  }

  public async setPerson(churchId: string, id: string, contentType: string, contentId: string, submittedBy: string | null, revisedBy: string) {
    await getDb().updateTable("formSubmissions").set({
      contentType,
      contentId,
      submittedBy,
      revisedBy,
      revisionDate: sql<Date>`NOW()`
    }).where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("formSubmissions").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("formSubmissions").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string) {
    return getDb().selectFrom("formSubmissions").selectAll().where("churchId", "=", churchId).execute();
  }

  public loadForContent(churchId: string, contentType: string, contentId: string) {
    return this.loadForContentIds(churchId, contentType, [contentId]);
  }

  public async loadForContentIds(churchId: string, contentType: string, contentIds: string[]) {
    if (!contentIds.length) return [];
    return getDb().selectFrom("formSubmissions").selectAll()
      .where("churchId", "=", churchId)
      .where("contentType", "=", contentType)
      .where("contentId", "in", contentIds)
      .execute();
  }

  public loadByFormId(churchId: string, formId: string) {
    return this.loadByFormIds(churchId, [formId]);
  }

  public async loadByFormIds(churchId: string, formIds: string[]) {
    if (!formIds.length) return [];
    return getDb().selectFrom("formSubmissions").selectAll()
      .where("churchId", "=", churchId)
      .where("formId", "in", formIds)
      .orderBy("submissionDate", "desc")
      .execute();
  }

  public async loadForSubmitter(churchId: string, personId: string) {
    return getDb().selectFrom("formSubmissions as fs")
      .innerJoin("forms as f", (join) => join.onRef("f.id", "=", "fs.formId").onRef("f.churchId", "=", "fs.churchId"))
      .selectAll("fs")
      .select("f.name as formName")
      .where("fs.churchId", "=", churchId)
      .where((eb) => eb.or([
        eb("fs.submittedBy", "=", personId),
        eb.and([eb("fs.contentType", "=", "person"), eb("fs.contentId", "=", personId)])
      ]))
      .where("f.removed", "=", false)
      .where("f.contentType", "=", "form")
      .orderBy("fs.submissionDate", "desc")
      .limit(50)
      .execute();
  }

  public saveAll(models: FormSubmission[]) {
    return Promise.all(models.map(model => this.save(model)));
  }

  public insert(model: FormSubmission): Promise<FormSubmission> {
    return this.create(model);
  }

  protected rowToModel(row: FormSubmissionRow): FormSubmission {
    const result: FormSubmission = {
      id: row.id,
      churchId: row.churchId,
      formId: row.formId,
      contentType: row.contentType,
      contentId: row.contentId,
      submissionDate: row.submissionDate,
      submittedBy: row.submittedBy,
      revisionDate: row.revisionDate,
      revisedBy: row.revisedBy
    };
    if (row.formName !== undefined) result.form = { id: row.formId, name: row.formName };
    return result;
  }

  public convertToModel(_churchId: string, data: FormSubmissionRow) {
    if (!data) return null;
    return this.rowToModel(data);
  }

  public convertAllToModel(_churchId: string, data: FormSubmissionRow[]) {
    if (!Array.isArray(data)) return [];
    return data.map((d) => this.rowToModel(d));
  }
}
