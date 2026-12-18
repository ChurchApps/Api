import { controller, httpPost } from "inversify-express-utils";
import express from "express";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { ArrayHelper } from "@churchapps/apihelper";
import { OpenAiHelper, Permissions, PersonHelper } from "../helpers/index.js";
import { Person } from "../models/index.js";

// Person rows plus the derived fields the AI filters compare against.
type QueriedPerson = Person & { age?: string; yearsMarried?: string; birthMonth?: number; anniversaryMonth?: number };

@controller("/membership/query")
export class QueryController extends MembershipBaseController {
  @httpPost("/members")
  public async queryMembers(req: express.Request<{}, {}, { text?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.view)) return this.json({}, 401);
      const { text } = req.body;

      if (text && text !== "") {
        if (process.env.ENVIRONMENT === "selfhost" && !process.env.OPENAI_API_KEY && !process.env.OPENROUTER_API_KEY) return { error: "AI is disabled" };
        await OpenAiHelper.initialize();
        const apiRequestPrompt = await OpenAiHelper.buildPrompt(text);
        const aiResponse = await OpenAiHelper.getCompletion(apiRequestPrompt);
        if (aiResponse && aiResponse.length > 0) {
          let peopleData: QueriedPerson[] = await this.repos.person.loadAll(au.churchId);
          aiResponse.forEach((resp: { field: string; value: string; operator: string }) => {
            switch (resp.field) {
              case "age":
                peopleData.forEach((p) => {
                  p.age = PersonHelper.getAge(p.birthDate);
                });
                peopleData = ArrayHelper.getAllOperator(peopleData, "age", resp.value, resp.operator, "number");
                break;
              case "yearsMarried":
                peopleData.forEach((p) => {
                  p.yearsMarried = PersonHelper.getAge(p.anniversary);
                });
                peopleData = ArrayHelper.getAllOperator(peopleData, "yearsMarried", resp.value, resp.operator, "number");
                break;
              case "birthMonth":
                peopleData.forEach((p) => {
                  p.birthMonth = PersonHelper.getBirthMonth(p.birthDate);
                });
                peopleData = ArrayHelper.getAllOperator(peopleData, "birthMonth", resp.value, resp.operator, "number");
                break;
              case "anniversaryMonth":
                peopleData.forEach((p) => {
                  p.anniversaryMonth = PersonHelper.getBirthMonth(p.anniversary);
                });
                peopleData = ArrayHelper.getAllOperator(peopleData, "anniversaryMonth", resp.value, resp.operator, "number");
                break;
              case "anniversary": peopleData = ArrayHelper.getAllOperator(peopleData, "anniversary", resp.value, resp.operator); break;
              // case "phone"
              default: peopleData = ArrayHelper.getAllOperator(peopleData, resp.field, resp.value, resp.operator); break;
            }
          });
          const result = this.repos.person.convertAllToModelWithPermissions(au.churchId, peopleData, au.checkAccess(Permissions.people.edit));
          return result;
        } else {
          return { error: "No valid response from AI service" };
        }
      } else {
        return { error: "Search text is required" };
      }
    });
  }
}
