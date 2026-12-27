import { controller, httpPost, httpGet, requestParam, httpDelete } from "inversify-express-utils";
import { RolePermission } from "../models/index.js";
import express from "express";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { Permissions } from "../helpers/index.js";

@controller("/membership/rolepermissions")
export class RolePermissionController extends MembershipBaseController {
  @httpGet("/roles/:id")
  public async loadByRole(@requestParam("id") id: string, req: express.Request<{}, {}, []>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.roles.view)) return this.json({}, 401);
      else {
        let permissions: RolePermission[] = [];
        if (id === "null") {
          const everyonePermission = await this.repos.rolePermission.loadForEveryone(au.churchId);
          permissions = everyonePermission.map((e) => {
            delete e.churchName;
            delete e.subDomain;
            return e;
          });
        } else permissions = await this.repos.rolePermission.loadByRoleId(au.churchId, id);

        return this.json(permissions, 200);
      }
    });
  }

  @httpDelete("/:id")
  public async deletePermission(@requestParam("id") id: string, req: express.Request<{}, {}, []>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.roles.edit)) return this.json({}, 401);
      else {
        await this.repos.rolePermission.delete(au.churchId, id);
        return this.json([], 200);
      }
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, RolePermission[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.roles.edit)) return this.json({}, 401);
      else {
        let rolePermissions: RolePermission[] = req.body;
        if (!(await this.rolesInChurch(rolePermissions.map((rp) => rp.roleId), au.churchId))) return this.json({ error: "Invalid role" }, 400);
        // Server perms are platform-wide and only granted from the universal church "0".
        if (au.churchId !== "0" && rolePermissions.some((rp) => rp.contentType === "Server")) return this.json({ error: "Invalid permission" }, 400);
        // Editing the Lessons.church catalogue is granted by ChurchApps, not by a church's own admins.
        if (au.churchId !== "0" && !au.checkAccess(Permissions.server.admin) && rolePermissions.some((rp) => (rp.contentType as string) === "Lessons")) return this.json({ error: "Invalid permission" }, 400);
        const promises: Promise<RolePermission>[] = [];
        rolePermissions.forEach((rolePermission) => {
          rolePermission.churchId = au.churchId;
          promises.push(this.repos.rolePermission.save(rolePermission));
        });
        rolePermissions = await Promise.all(promises);
        return this.json(rolePermissions, 200);
      }
    });
  }
}
