import { controller, httpGet, httpPost, httpDelete, requestParam } from "inversify-express-utils";
import express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { Permissions } from "../helpers/index.js";
import { CustomField, PersonField } from "../models/index.js";
import { CustomFieldHelper } from "../helpers/CustomFieldHelper.js";
import { CustomFieldPermissionHelper as Perm } from "../helpers/CustomFieldPermissionHelper.js";

const MAX_FIELDS = 100;

// Legacy person-field definitions, stored in customFields (entityType "person"). A field's config.permissions
// and pack ownership apply here exactly as on /membership/customfields, so these routes can't get around them.
@controller("/membership/personfields")
export class PersonFieldController extends MembershipBaseController {

  // Pack-owned or permission-restricted fields are managed by whoever holds Settings Edit (and the field's own edit permission).
  private static isProtected(field: CustomField): boolean {
    const perms = CustomFieldHelper.fieldPermissions(field);
    return field.source === "manifest" || !!perms.view || !!perms.edit;
  }

  private static canManage(au: AuthenticatedUser, field: CustomField): boolean {
    if (!Perm.canEditField(au, field)) return false;
    return !PersonFieldController.isProtected(field) || au.checkAccess(Permissions.settings.edit);
  }

  @httpGet("/")
  public async getAll(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.view)) return this.json({}, 401);
      const [data, defs] = await Promise.all([
        this.repos.personField.loadAll(au.churchId),
        this.repos.customField.loadByChurch(au.churchId, "person", true)
      ]);
      const visible = new Set(this.repos.customField.convertAllToModel(defs).filter((f) => Perm.canViewField(au, f)).map((f) => f.id));
      return this.repos.personField.convertAllToModel(au.churchId, data.filter((f) => visible.has(f.id)));
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, PersonField[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.edit)) return this.json({}, 401);
      const items = req.body;
      if (!Array.isArray(items) || items.some((i) => !i || typeof i !== "object")) return this.json({ error: "Expected an array of person fields" }, 400);
      if (items.length > MAX_FIELDS) return this.json({ error: `At most ${MAX_FIELDS} fields per request` }, 400);

      // Check every existing field before writing any.
      const ids = items.map((i) => i.id).filter((id): id is string => typeof id === "string" && !!id);
      const existing = new Map(this.repos.customField.convertAllToModel(await this.repos.customField.loadByIds(au.churchId, ids)).map((f) => [f.id, f]));
      for (const item of items) {
        const current = item.id ? existing.get(item.id) : undefined;
        if (current && current.entityType !== "person") return this.json({}, 404);
        if (current && !PersonFieldController.canManage(au, current)) return this.json({ error: `You can't change "${current.name}"` }, 403);
      }

      const result: PersonField[] = [];
      for (const item of items) {
        const current = item.id ? existing.get(item.id) : undefined;
        // An id that isn't one of this church's fields creates a new field (with a fresh id).
        result.push(await this.repos.personField.save({ ...item, id: current?.id, churchId: au.churchId }));
      }
      return this.repos.personField.convertAllToModel(au.churchId, result);
    });
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.edit)) return this.json({}, 401);
      const field = this.repos.customField.convertToModel(await this.repos.customField.loadById(au.churchId, id));
      if (!field || field.entityType !== "person") return this.json({}, 404);
      if (!PersonFieldController.canManage(au, field)) return this.json({ error: `You can't delete "${field.name}"` }, 403);
      // A pack's field would come back on its next sync; archive it (values kept) instead of deleting.
      if (field.source === "manifest") {
        await this.repos.customField.archive(au.churchId, id);
        return {};
      }
      await this.repos.personFieldValue.deleteForField(au.churchId, id);
      await this.repos.personField.delete(au.churchId, id);
      return {};
    });
  }
}
