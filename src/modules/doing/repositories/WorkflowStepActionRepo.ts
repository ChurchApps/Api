import { injectable } from "inversify";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { WorkflowStepAction } from "../models/index.js";
import { getDb } from "../db/index.js";

@injectable()
export class WorkflowStepActionRepo {
  public async save(model: WorkflowStepAction) {
    const values = {
      stepId: model.stepId,
      sort: model.sort,
      actionType: model.actionType,
      config: model.config
    };
    if (model.id) {
      await getDb().updateTable("workflowStepActions").set(values).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    } else {
      model.id = UniqueIdHelper.shortId();
      await getDb().insertInto("workflowStepActions").values({ id: model.id, churchId: model.churchId, ...values }).execute();
    }
    return model;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("workflowStepActions").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async deleteForStep(churchId: string, stepId: string) {
    await getDb().deleteFrom("workflowStepActions").where("churchId", "=", churchId).where("stepId", "=", stepId).execute();
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("workflowStepActions").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadForStep(churchId: string, stepId: string) {
    return getDb().selectFrom("workflowStepActions").selectAll().where("churchId", "=", churchId).where("stepId", "=", stepId).orderBy("sort").execute();
  }

  public async loadForWorkflow(churchId: string, workflowId: string) {
    return getDb().selectFrom("workflowStepActions as a")
      .innerJoin("workflowSteps as s", "s.id", "a.stepId")
      .selectAll("a")
      .where("a.churchId", "=", churchId)
      .where("s.workflowId", "=", workflowId)
      .orderBy("a.sort")
      .execute();
  }
}
