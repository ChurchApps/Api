import { injectable } from "inversify";
import { sql } from "kysely";
import { getDb } from "../db/index.js";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { Question, QuestionCondition } from "../models/index.js";
import type { MembershipDatabase } from "../db/DatabaseTypes.js";
import { withDemoOwner } from "../../../shared/infrastructure/demo/PublicRouting.js";

// A questions row as stored (showIf is the JSON string the repo wrote), or a model being read back after save.
type QuestionRow = MembershipDatabase["questions"] | Question;

@injectable()
export class QuestionRepo {
  public async save(model: Question) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(question: Question): Promise<Question> {
    question.id = UniqueIdHelper.shortId();
    const choices = QuestionRepo.serializeChoices(question.choices);
    await getDb().insertInto("questions").values({
      id: question.id,
      churchId: question.churchId,
      formId: question.formId,
      parentId: question.parentId,
      title: question.title,
      description: question.description,
      fieldType: question.fieldType,
      placeholder: question.placeholder,
      sort: question.sort,
      required: question.required,
      choices,
      showIf: QuestionRepo.serializeShowIf(question.showIf),
      removed: false
    }).execute();
    return question;
  }

  private async update(question: Question): Promise<Question> {
    const choices = QuestionRepo.serializeChoices(question.choices);
    await getDb().updateTable("questions").set({
      formId: question.formId,
      parentId: question.parentId,
      title: question.title,
      description: question.description,
      fieldType: question.fieldType,
      placeholder: question.placeholder,
      sort: question.sort,
      required: question.required,
      choices,
      showIf: QuestionRepo.serializeShowIf(question.showIf)
    }).where("id", "=", question.id).where("churchId", "=", question.churchId).execute();
    return question;
  }

  public async delete(churchId: string, id: string) {
    const question = (await getDb().selectFrom("questions").select(["formId", "sort"]).where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
    if (!question) return;
    await getDb().updateTable("questions").set({ sort: sql<string>`sort-1` }).where("churchId", "=", churchId).where("formId", "=", question.formId).where("sort", ">", sql<string>`${+question.sort}`).execute();
    // Previous CONCAT('d', sort) trick failed because sort is INT, not VARCHAR.
    await getDb().updateTable("questions").set({ removed: sql<boolean>`${1}` }).where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("questions").selectAll().where("id", "=", id).where("churchId", "=", churchId).where("removed", "=", false).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string) {
    return getDb().selectFrom("questions").selectAll().where("churchId", "=", churchId).where("removed", "=", false).orderBy("sort").execute();
  }

  public async loadForForm(churchId: string, formId: string) {
    return getDb().selectFrom("questions").selectAll()
      .where("churchId", "=", churchId)
      .where("formId", "=", formId)
      .where("removed", "=", false)
      .orderBy("sort")
      .execute();
  }

  public async loadForUnrestrictedForm(formId: string) {
    return withDemoOwner("form", formId, async (owner) => {
      let query = getDb().selectFrom("questions as q")
        .innerJoin("forms as f", (join) => join.onRef("f.id", "=", "q.formId").onRef("f.churchId", "=", "q.churchId"))
        .selectAll("q")
        .where("q.formId", "=", formId)
        .where("q.removed", "=", false)
        .where((eb) => eb.or([eb("f.restricted", "=", false), eb("f.restricted", "is", null)]))
        .where("f.removed", "=", false)
        .orderBy("q.sort");
      if (owner) query = query.where("q.churchId", "=", owner);
      return query.execute();
    }, []);
  }

  public async moveQuestionUp(churchId: string, id: string) {
    await this.moveQuestion(churchId, id, -1);
  }

  public async moveQuestionDown(churchId: string, id: string) {
    await this.moveQuestion(churchId, id, 1);
  }

  // Swap with the neighbor by position and renumber 1..n, so gaps or duplicate sort values
  // left by save and delete cannot turn a move into a no-op.
  private async moveQuestion(churchId: string, id: string, offset: number) {
    const question = (await getDb().selectFrom("questions").select(["formId", "sort"]).where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
    if (!question) return;
    const questions = await this.loadForForm(churchId, question.formId);
    const index = questions.findIndex((q) => q.id === id);
    const target = index + offset;
    if (index === -1 || target < 0 || target >= questions.length) return;
    [questions[index], questions[target]] = [questions[target], questions[index]];
    for (let i = 0; i < questions.length; i++) {
      if (+questions[i].sort === i + 1) continue;
      await getDb().updateTable("questions").set({ sort: sql<string>`${i + 1}` }).where("id", "=", questions[i].id).where("churchId", "=", churchId).execute();
    }
  }

  public saveAll(models: Question[]) {
    const promises: Promise<Question>[] = [];
    models.forEach((model) => { promises.push(this.save(model)); });
    return Promise.all(promises);
  }

  public insert(model: Question): Promise<Question> {
    return this.create(model);
  }

  protected rowToModel(row: QuestionRow): Question {
    const result: Question = {
      id: row.id,
      churchId: row.churchId,
      formId: row.formId,
      parentId: row.parentId,
      title: row.title,
      description: row.description,
      fieldType: row.fieldType,
      placeholder: row.placeholder,
      required: row.required,
      sort: row.sort,
      // Question.choices is typed as a string, but clients get the parsed array.
      choices: QuestionRepo.parseChoices(row.choices) as string,
      showIf: QuestionRepo.parseShowIf(row.showIf)
    };
    return result;
  }

  // A client that sends choices already as a JSON string must not get it encoded twice.
  private static serializeChoices(choices: unknown) {
    if (typeof choices === "string") {
      try { return JSON.stringify(JSON.parse(choices)); } catch { /* plain text, encode as-is */ }
    }
    return JSON.stringify(choices);
  }

  private static serializeShowIf(showIf: QuestionCondition | null | undefined) {
    if (!showIf?.questionId) return null;
    return JSON.stringify({ questionId: showIf.questionId, value: showIf.value || "" });
  }

  private static parseShowIf(raw: unknown): QuestionCondition | null {
    if (!raw) return null;
    try {
      const value = typeof raw === "string" ? JSON.parse(raw) : raw;
      return value?.questionId ? { questionId: value.questionId, value: value.value || "" } : null;
    } catch {
      return null;
    }
  }

  // Forms copied before the duplicate fix (#1097) hold choices JSON-encoded twice, so one
  // parse yields a string. Unwrap that, and never hand clients anything but an array.
  private static parseChoices(raw: unknown): unknown {
    if (raw === null || raw === undefined) return raw;
    let value: unknown = raw;
    for (let i = 0; i < 2 && typeof value === "string"; i++) {
      try {
        value = JSON.parse(value);
      } catch {
        // Seed data stores raw text in choices, not JSON.
        return [];
      }
    }
    if (value === null || value === undefined) return value;
    return Array.isArray(value) ? value : [];
  }

  public convertToModel(_churchId: string, data: QuestionRow) {
    if (!data) return null;
    return this.rowToModel(data);
  }

  public convertAllToModel(_churchId: string, data: QuestionRow[]) {
    if (!Array.isArray(data)) return [];
    return data.map((d) => this.rowToModel(d));
  }
}
