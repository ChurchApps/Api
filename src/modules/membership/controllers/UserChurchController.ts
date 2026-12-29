import { controller, httpDelete, httpGet, httpPatch, httpPost, requestParam } from "inversify-express-utils";
import express from "express";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { UserChurch } from "../models/index.js";
import { Permissions } from "../helpers/index.js";

@controller("/membership/userchurch")
export class UserChurchController extends MembershipBaseController {
  @httpPatch("/:userId")
  public async update(@requestParam("userId") userId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (userId !== au.id && !au.checkAccess(Permissions.people.edit)) return this.json({}, 401);
      const { appName } = req.body;
      const churchId = au.churchId;
      await this.repos.accessLog.create({ appName: appName || "", churchId, userId });
      const existing = await this.repos.userChurch.loadByUserId(userId, churchId);
      if (!existing) {
        return this.json({ message: "No church found for user" }, 400);
      } else {
        const existingUserChurch = existing as UserChurch;
        const updatedUserChrurch: UserChurch = {
          id: existingUserChurch?.id,
          userId,
          personId: existingUserChurch.personId,
          churchId,
          lastAccessed: new Date()
        };
        await this.repos.userChurch.save(updatedUserChrurch);
      }
      return existing;
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, UserChurch, { userId: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.edit)) return this.json({}, 401);
      const userId = req.query.userId || au.id;
      if (!req.body?.personId || !(await this.repos.person.load(au.churchId, req.body.personId))) return this.json({ message: "Person not found" }, 400);
      const record = await this.repos.userChurch.loadByUserId(userId, au.churchId);
      let result: UserChurch = {};
      if (!record) {
        const userChurch: UserChurch = {
          userId,
          churchId: au.churchId,
          personId: req.body.personId
        };
        const data = await this.repos.userChurch.save(userChurch);
        result = this.repos.userChurch.convertToModel(au.churchId, data);
      }
      return result;
    });
  }

  @httpGet("/userid/:userId")
  public async getByUserId(@requestParam("userId") userId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (userId !== au.id && !au.checkAccess(Permissions.people.view) && !au.checkAccess(Permissions.roles.view)) return this.json({}, 401);
      const record = await this.repos.userChurch.loadByUserId(userId, au.churchId);
      return this.repos.userChurch.convertToModel(au.churchId, record);
    });
  }

  @httpGet("/personid/:personId")
  public async getByPersonId(@requestParam("personId") personId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (personId !== au.personId && !au.checkAccess(Permissions.people.view)) return this.json({}, 401);
      const record = await this.repos.userChurch.loadByPersonId(personId, au.churchId);
      if (!record) return null;
      return { email: record.email };
    });
  }

  @httpGet("/logins")
  public async getLogins(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.view)) return this.json({}, 401);
      return this.repos.userChurch.loadLoginsForChurch(au.churchId);
    });
  }

  @httpGet("/user/:userId")
  public async loadForUser(@requestParam("userId") userId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.json({}, 401);

      const userChurches = await this.repos.userChurch.loadForUser(userId);
      return this.json(userChurches, 200);
    });
  }

  @httpDelete("/record/:userId/:churchId/:personId")
  public async deleteRecord(
    @requestParam("userId") userId: string,
    @requestParam("churchId") churchId: string,
    @requestParam("personId") personId: string,
      req: express.Request,
      res: express.Response
  ): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      // Users may leave any church they belong to; admins may only act within their own church.
      const isSelf = userId === au.id;
      if (!isSelf && (churchId !== au.churchId || !au.checkAccess(Permissions.roles.edit))) return this.json({}, 401);
      await this.repos.userChurch.deleteRecord(userId, isSelf ? churchId : au.churchId, personId);
      return this.json({});
    });
  }
}
