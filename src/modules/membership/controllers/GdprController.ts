import { controller, httpGet, httpDelete } from "inversify-express-utils";
import express from "express";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { Permissions } from "../helpers/index.js";
import { GdprExportHelper } from "../helpers/GdprExportHelper.js";
import { GdprErasureHelper } from "../helpers/GdprErasureHelper.js";
import { WebhookDispatcher } from "../../../shared/webhooks/WebhookDispatcher.js";

@controller("/membership/gdpr")
export class GdprController extends MembershipBaseController {

  @httpGet("/people/:personId/export")
  public async exportPerson(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.domain.admin)) return this.denyAccess(["Access denied"]);
      const personId = req.params.personId;
      const includeConfidentialNotes = au.checkAccess(Permissions.people.viewConfidentialNotes);
      return GdprExportHelper.exportPersonData(au.churchId, personId, this.repos, { includeConfidentialNotes, au });
    });
  }

  @httpDelete("/people/:personId/anonymize")
  public async anonymizePerson(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.domain.admin)) return this.denyAccess(["Access denied"]);
      const personId = req.params.personId;
      const userChurch = await this.repos.userChurch.loadByPersonId(personId, au.churchId);
      const userId = userChurch?.userId || null;

      const person = await this.repos.person.load(au.churchId, personId);
      try {
        await GdprErasureHelper.anonymize(au.churchId, personId, userId, this.repos);
      } catch (e) {
        return this.json({ errors: [(e as Error).message] }, 400);
      }
      await WebhookDispatcher.emit(au.churchId, "person.destroyed", { id: personId, churchId: au.churchId, email: person?.email });
      return {};
    });
  }

}
