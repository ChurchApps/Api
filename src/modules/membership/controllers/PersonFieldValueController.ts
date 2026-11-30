import { controller, httpGet, httpPost, requestParam } from "inversify-express-utils";
import express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { Permissions } from "../helpers/index.js";
import { CustomField, PersonFieldValue } from "../models/index.js";
import { CustomFieldHelper, ENTITY_ID_PATTERN } from "../helpers/CustomFieldHelper.js";
import { CustomFieldPermissionHelper as Perm } from "../helpers/CustomFieldPermissionHelper.js";

const ENTITY = "person";
const MAX_WRITES = 1000;

// Legacy person-field values, stored in customFieldValues (entityType "person"). A field's config.permissions
// view/edit and value validation apply here exactly as on /membership/customfieldvalues.
@controller("/membership/personfieldvalues")
export class PersonFieldValueController extends MembershipBaseController {

  private async viewableFieldIds(au: AuthenticatedUser): Promise<Set<string>> {
    const fields = this.repos.customField.convertAllToModel(await this.repos.customField.loadByChurch(au.churchId, ENTITY, true));
    return new Set(fields.filter((f) => Perm.canViewField(au, f)).map((f) => f.id));
  }

  @httpGet("/person/:personId")
  public async getForPerson(@requestParam("personId") personId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.view)) return this.json({}, 401);
      const [data, visible] = await Promise.all([
        this.repos.personFieldValue.loadForPerson(au.churchId, personId),
        this.viewableFieldIds(au)
      ]);
      return this.repos.personFieldValue.convertAllToModel(au.churchId, data.filter((v) => visible.has(v.fieldId)));
    });
  }

  @httpGet("/field/:fieldId")
  public async getForField(@requestParam("fieldId") fieldId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.view)) return this.json({}, 401);
      const field = this.repos.customField.convertToModel(await this.repos.customField.loadById(au.churchId, fieldId));
      if (!field || field.entityType !== ENTITY) return [];
      if (!Perm.canViewField(au, field)) return this.json({}, 403);
      const data = await this.repos.personFieldValue.loadForField(au.churchId, fieldId);
      return this.repos.personFieldValue.convertAllToModel(au.churchId, data);
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, PersonFieldValue[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.edit)) return this.json({}, 401);
      const items = req.body;
      if (!Array.isArray(items) || items.some((i) => !i || typeof i !== "object")) return this.json({ error: "Expected an array of person field values" }, 400);
      if (items.length > MAX_WRITES) return this.json({ error: `At most ${MAX_WRITES} values per request` }, 400);
      if (items.length === 0) return [];

      // Resolve and check every item before writing any; one query loads every field the batch names.
      const fieldIds = [...new Set(items.map((i) => i.fieldId).filter((id): id is string => typeof id === "string" && !!id))];
      const fields = new Map<string, CustomField>(this.repos.customField.convertAllToModel(await this.repos.customField.loadByIds(au.churchId, fieldIds)).map((f) => [f.id, f]));
      const errors: { index: number; fieldId?: string; message: string }[] = [];
      const writes: { entityType: string; entityId: string; fieldId: string; fieldKey: string; value: unknown }[] = [];
      for (const [index, item] of items.entries()) {
        if (typeof item.personId !== "string" || !ENTITY_ID_PATTERN.test(item.personId)) return this.json({ error: `[${index}].personId is required` }, 400);
        const field = fields.get(item.fieldId);
        if (!field || field.entityType !== ENTITY) return this.json({ error: `[${index}] no person field with id "${String(item.fieldId ?? "")}"` }, 400);
        if (!Perm.canEditField(au, field)) return this.json({ error: `You can't edit "${field.name}"` }, 403);
        const message = CustomFieldHelper.validateValue(field, item.value);
        if (message) errors.push({ index, fieldId: field.id, message: `${field.name} ${message}` });
        writes.push({ entityType: ENTITY, entityId: item.personId, fieldId: field.id, fieldKey: field.keyName, value: item.value });
      }
      if (errors.length) return this.json({ errors }, 400);

      await this.repos.customFieldValue.upsertMany(au.churchId, writes);

      const personIds = [...new Set(writes.map((w) => w.entityId))];
      const [rows, visible] = await Promise.all([
        this.repos.customFieldValue.loadForEntities(au.churchId, ENTITY, personIds),
        this.viewableFieldIds(au)
      ]);
      return rows.filter((r) => visible.has(r.fieldId)).map((r) => ({ id: r.id, churchId: r.churchId, personId: r.entityId, fieldId: r.fieldId, value: r.value }));
    });
  }
}
