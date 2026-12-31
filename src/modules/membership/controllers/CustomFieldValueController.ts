import { controller, httpGet, httpPost, requestParam } from "inversify-express-utils";
import express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { CustomField, CustomFieldValue } from "../models/index.js";
import { CustomFieldHelper, ENTITY_ID_PATTERN } from "../helpers/CustomFieldHelper.js";
import { CustomFieldPermissionHelper as Perm } from "../helpers/CustomFieldPermissionHelper.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";

interface ValueInput {
  entityType?: string;
  entityId?: string;
  fieldId?: string;
  fieldKey?: string;
  value?: unknown;
}

const MAX_QUERY_IDS = 5000;
const MAX_WRITES = 1000;
// The settings the member app needs to draw a field; permissions and defaults stay on the server.
const SELF_CONFIG_KEYS = ["choices", "helperText", "placeholder", "required", "validation"];

// Custom field values on any object. Entity view/edit permission applies to every row; a field's own
// config.permissions.view / .edit narrows it further, enforced here so hidden values never leave the API.
@controller("/membership/customfieldvalues")
export class CustomFieldValueController extends MembershipBaseController {

  private async fieldsFor(churchId: string, entityType: string): Promise<CustomField[]> {
    return this.repos.customField.convertAllToModel(await this.repos.customField.loadByChurch(churchId, entityType, true));
  }

  private visible(au: AuthenticatedUser, fields: CustomField[], rows: CustomFieldValue[]): CustomFieldValue[] {
    const byId = new Map(fields.map((f) => [f.id, f]));
    return this.repos.customFieldValue.convertAllToModel(rows.filter((r) => {
      const field = byId.get(r.fieldId);
      return !!field && Perm.canViewField(au, field);
    }));
  }

  private async memberAppFields(churchId: string): Promise<CustomField[]> {
    const fields = this.repos.customField.convertAllToModel(await this.repos.customField.loadByChurch(churchId, "person"));
    return fields.filter((f) => CustomFieldHelper.memberAppMode(f));
  }

  // The marked fields as the member app draws them, and this person's stored text by field key.
  private async selfView(churchId: string, personId: string, fields: CustomField[]) {
    const rows = fields.length ? await this.repos.customFieldValue.loadForEntity(churchId, "person", personId) : [];
    const byFieldId = new Map(rows.map((r) => [r.fieldId, r.value]));
    return {
      fields: fields.map((f) => {
        const config = f.config ?? {};
        const shown = Object.fromEntries(SELF_CONFIG_KEYS.filter((k) => config[k] !== undefined).map((k) => [k, config[k]]));
        return { key: f.keyName, label: f.name, type: f.fieldType, mode: CustomFieldHelper.memberAppMode(f), ...shown };
      }),
      values: Object.fromEntries(fields.filter((f) => byFieldId.has(f.id)).map((f) => [f.keyName, byFieldId.get(f.id)]))
    };
  }

  // The signed-in person's own values for the fields their church shows in the member app. The church's mark is the
  // grant, so neither the caller's roles nor the field's staff permissions change what comes back.
  @httpGet("/self")
  public async getSelf(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.personId) return this.json({}, 401);
      return this.selfView(au.churchId, au.personId, await this.memberAppFields(au.churchId));
    });
  }

  // Saves the signed-in person's own editable fields, for churches that don't review profile changes. Always
  // writes to au.personId; an entityId in the body is ignored.
  @httpPost("/self")
  public async saveSelf(req: express.Request<{}, {}, ValueInput[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.editSelf) || !au.personId) return this.json({}, 401);
      const items = req.body;
      if (!Array.isArray(items) || !items.length || items.some((i) => !i || typeof i !== "object")) return this.json({ errors: ["Expected an array of values"] }, 400);
      if (items.length > MAX_WRITES) return this.json({ errors: [`At most ${MAX_WRITES} values per request`] }, 400);
      const settings = this.repos.setting.convertAllToModel(au.churchId, await this.repos.setting.loadPublicSettings(au.churchId)) || [];
      if (settings.some((s) => s.keyName === "directoryApprovalGroupId" && s.value)) return this.json({ errors: ["Profile changes are made through directory approval"] }, 403);

      const fields = await this.memberAppFields(au.churchId);
      const writes = [];
      // Check every item before writing any.
      for (const { fieldKey, value } of items) {
        const field = fields.find((f) => f.keyName === fieldKey && CustomFieldHelper.memberAppMode(f) === "edit");
        if (!field) return this.json({ errors: [`"${fieldKey ?? ""}" is not a field you can change`] }, 400);
        const message = CustomFieldHelper.validateValue(field, value);
        if (message) return this.json({ errors: [`${field.name} ${message}`] }, 400);
        writes.push({ entityType: "person", entityId: au.personId, fieldId: field.id, fieldKey: field.keyName, value });
      }
      await this.repos.customFieldValue.upsertMany(au.churchId, writes);
      return this.selfView(au.churchId, au.personId, fields);
    });
  }

  @httpGet("/:entityType/:entityId")
  public async getForEntity(@requestParam("entityType") entityType: string, @requestParam("entityId") entityId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!Perm.isEntityType(entityType)) return this.json({ error: `Unknown entityType "${entityType}"` }, 400);
      if (!ENTITY_ID_PATTERN.test(entityId || "")) return this.json({ error: "entityId is not a valid id" }, 400);
      if (!Perm.canViewEntity(au, entityType)) return this.json({}, 401);
      const [fields, rows] = await Promise.all([
        this.fieldsFor(au.churchId, entityType),
        this.repos.customFieldValue.loadForEntity(au.churchId, entityType, entityId)
      ]);
      return this.visible(au, fields, rows);
    });
  }

  // Batch load for tables: one request for every visible row instead of one per record.
  @httpPost("/query")
  public async query(req: express.Request<{}, {}, { entityType?: string; entityIds?: string[]; fieldKeys?: string[] }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { entityType, entityIds, fieldKeys } = req.body || {};
      if (!Perm.isEntityType(entityType)) return this.json({ error: "entityType must be one of the known object types" }, 400);
      if (!Array.isArray(entityIds)) return this.json({ error: "entityIds must be an array" }, 400);
      if (entityIds.length > MAX_QUERY_IDS) return this.json({ error: `At most ${MAX_QUERY_IDS} entityIds per request` }, 400);
      if (entityIds.some((id) => typeof id !== "string" || !ENTITY_ID_PATTERN.test(id))) return this.json({ error: "entityIds must be valid ids" }, 400);
      if (fieldKeys !== undefined && !Array.isArray(fieldKeys)) return this.json({ error: "fieldKeys must be an array" }, 400);
      if (!Perm.canViewEntity(au, entityType)) return this.json({}, 401);
      if (entityIds.length === 0) return [];
      const [fields, rows] = await Promise.all([
        this.fieldsFor(au.churchId, entityType),
        this.repos.customFieldValue.loadForEntities(au.churchId, entityType, entityIds, fieldKeys)
      ]);
      return this.visible(au, fields, rows);
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, ValueInput | ValueInput[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const items = (Array.isArray(req.body) ? req.body : [req.body]) as ValueInput[];
      if (!items.length || items.some((i) => !i || typeof i !== "object")) return this.json({ error: "Expected an array of values" }, 400);
      if (items.length > MAX_WRITES) return this.json({ error: `At most ${MAX_WRITES} values per request` }, 400);

      const fieldsByType = new Map<string, CustomField[]>();
      const resolved: { item: ValueInput; field: CustomField }[] = [];
      const errors: { index: number; fieldKey?: string; message: string }[] = [];
      // Resolve and check every item before writing any.
      for (const [index, item] of items.entries()) {
        if (!Perm.isEntityType(item.entityType)) return this.json({ error: `[${index}].entityType must be one of the known object types` }, 400);
        if (typeof item.entityId !== "string" || !ENTITY_ID_PATTERN.test(item.entityId)) return this.json({ error: `[${index}].entityId is required` }, 400);
        if (!Perm.canEditEntity(au, item.entityType)) return this.json({}, 401);
        if (!fieldsByType.has(item.entityType)) fieldsByType.set(item.entityType, await this.fieldsFor(au.churchId, item.entityType));
        const fields = fieldsByType.get(item.entityType);
        const field = item.fieldId ? fields.find((f) => f.id === item.fieldId) : fields.find((f) => f.keyName === item.fieldKey);
        if (!field || (item.fieldKey && field.keyName !== item.fieldKey)) {
          return this.json({ error: `[${index}] no ${item.entityType} field ${item.fieldId ? `with id "${item.fieldId}"` : `with key "${item.fieldKey ?? ""}"`}` }, 400);
        }
        if (!Perm.canEditField(au, field)) return this.json({ error: `You can't edit "${field.name}"` }, 403);
        const message = CustomFieldHelper.validateValue(field, item.value);
        if (message) errors.push({ index, fieldKey: field.keyName, message: `${field.name} ${message}` });
        resolved.push({ item, field });
      }
      if (errors.length) return this.json({ errors }, 400);

      await this.repos.customFieldValue.upsertMany(au.churchId, resolved.map(({ item, field }) => ({ entityType: item.entityType, entityId: item.entityId, fieldId: field.id, fieldKey: field.keyName, value: item.value })));

      const touched = new Map<string, Set<string>>();
      for (const { item } of resolved) {
        if (!touched.has(item.entityType)) touched.set(item.entityType, new Set());
        touched.get(item.entityType).add(item.entityId);
      }
      const result: CustomFieldValue[] = [];
      for (const [entityType, ids] of touched) {
        const rows = await this.repos.customFieldValue.loadForEntities(au.churchId, entityType, [...ids]);
        result.push(...this.visible(au, fieldsByType.get(entityType), rows));
      }
      return result;
    });
  }
}
