import { controller, httpGet, httpPost, requestParam } from "inversify-express-utils";
import express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { CustomField, CustomFieldValue } from "../models/index.js";
import { CustomFieldHelper, ENTITY_ID_PATTERN } from "../helpers/CustomFieldHelper.js";
import { CustomFieldPermissionHelper as Perm } from "../helpers/CustomFieldPermissionHelper.js";

interface ValueInput {
  entityType?: string;
  entityId?: string;
  fieldId?: string;
  fieldKey?: string;
  value?: unknown;
}

const MAX_QUERY_IDS = 5000;
const MAX_WRITES = 1000;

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
