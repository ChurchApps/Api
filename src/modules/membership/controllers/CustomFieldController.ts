import { controller, httpGet, httpPost, httpDelete, requestParam } from "inversify-express-utils";
import express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import { CUSTOM_FIELD_TYPES } from "@churchapps/customizations";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { CustomField } from "../models/index.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";
import { CustomFieldHelper } from "../helpers/CustomFieldHelper.js";
import { CustomFieldPermissionHelper as Perm } from "../helpers/CustomFieldPermissionHelper.js";

interface CustomFieldInput {
  id?: string;
  entityType?: string;
  keyName?: string;
  name?: string;
  fieldType?: string;
  config?: Record<string, unknown> | null;
  configJson?: string | null;
  sort?: number;
  archived?: boolean;
}

const MAX_FIELDS = 100;
const MAX_CONFIG_LENGTH = 16_384;

// Custom field definitions on any object type. Access follows the object's view/edit permission; a field's own
// config.permissions narrows it. Pack-owned (source "manifest") fields, a field's config.permissions or memberApp and purging
// need Settings Edit, so editing an object's fields can't be used to unlock or take over restricted ones.
@controller("/membership/customfields")
export class CustomFieldController extends MembershipBaseController {

  private static samePermissions(a: { view?: string; edit?: string }, b: { view?: string; edit?: string }): boolean {
    return (a.view ?? null) === (b.view ?? null) && (a.edit ?? null) === (b.edit ?? null);
  }

  private static canSee(au: AuthenticatedUser, field: CustomField, isSettingsAdmin: boolean): boolean {
    return isSettingsAdmin || Perm.canViewField(au, field);
  }

  @httpGet("/")
  public async getAll(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const entityType = req.query.entityType?.toString() || "";
      const includeArchived = req.query.includeArchived?.toString() === "true";
      const admin = au.checkAccess(Permissions.settings.edit);
      let rows;
      if (entityType) {
        if (!Perm.isEntityType(entityType)) return this.json({ error: `Unknown entityType "${entityType}"` }, 400);
        if (!Perm.canViewEntity(au, entityType)) return this.json({}, 401);
        rows = await this.repos.customField.loadByChurch(au.churchId, entityType, includeArchived);
      } else {
        const viewable = new Set<string>(Perm.viewableEntityTypes(au));
        if (viewable.size === 0) return [];
        rows = (await this.repos.customField.loadByChurch(au.churchId, undefined, includeArchived)).filter((r) => viewable.has(r.entityType));
      }
      return this.repos.customField.convertAllToModel(rows).filter((f) => CustomFieldController.canSee(au, f, admin));
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, CustomFieldInput | CustomFieldInput[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const single = !Array.isArray(req.body);
      const items = (single ? [req.body] : req.body) as CustomFieldInput[];
      if (!items.length || items.some((i) => !i || typeof i !== "object")) return this.json({ error: "Expected a custom field or an array of them" }, 400);
      if (items.length > MAX_FIELDS) return this.json({ error: `At most ${MAX_FIELDS} fields per request` }, 400);
      const admin = au.checkAccess(Permissions.settings.edit);

      // Resolve and check everything before writing anything. An item without an id still matches an existing
      // field by (entityType, keyName), so it is checked as an update of that field, never a blind overwrite.
      const byId = new Map(this.repos.customField.convertAllToModel(await this.repos.customField.loadByIds(au.churchId, items.map((i) => i.id).filter(Boolean))).map((f) => [f.id, f]));
      const keyed = new Map<string, Map<string, CustomField>>();
      const byKey = async (entityType: string, keyName: string): Promise<CustomField | undefined> => {
        if (!keyed.has(entityType)) {
          const fields = this.repos.customField.convertAllToModel(await this.repos.customField.loadByChurch(au.churchId, entityType, true));
          keyed.set(entityType, new Map(fields.map((f) => [f.keyName, f])));
        }
        return keyed.get(entityType).get(keyName);
      };

      const models: CustomField[] = [];
      for (const [index, item] of items.entries()) {
        let current = item.id ? byId.get(item.id) : undefined;
        if (!current && !item.id && Perm.isEntityType(item.entityType) && CustomFieldHelper.isValidKey(item.keyName)) current = await byKey(item.entityType, item.keyName);
        const entityType = current?.entityType ?? item.entityType;
        if (!Perm.isEntityType(entityType)) return this.json({ error: `[${index}].entityType must be one of the known object types` }, 400);
        if (current && item.entityType && item.entityType !== current.entityType) return this.json({ error: `[${index}].entityType can't be changed` }, 400);
        if (!Perm.canEditEntity(au, entityType)) return this.json({}, 401);
        if (current && !Perm.canEditField(au, current)) return this.json({ error: `You can't change "${current.name}"` }, 403);
        if (current?.source === "manifest" && !admin) return this.json({ error: `"${current.name}" belongs to a customization pack; changing it needs Settings Edit` }, 403);
        if (!current && !item.name?.trim()) return this.json({ error: `[${index}].name is required` }, 400);
        if (item.fieldType !== undefined && !(CUSTOM_FIELD_TYPES as readonly string[]).includes(item.fieldType)) return this.json({ error: `[${index}].fieldType "${item.fieldType}" is not a custom field type` }, 400);
        if (item.sort !== undefined && item.sort !== null && !Number.isInteger(item.sort)) return this.json({ error: `[${index}].sort must be a whole number` }, 400);

        let configJson: string | null | undefined;
        let config: Record<string, unknown> | null | undefined;
        if (item.config !== undefined) {
          if (item.config !== null && (typeof item.config !== "object" || Array.isArray(item.config))) return this.json({ error: `[${index}].config must be an object` }, 400);
          config = item.config;
          configJson = item.config === null ? null : JSON.stringify(item.config);
        } else if (item.configJson !== undefined) {
          if (item.configJson !== null) {
            if (typeof item.configJson !== "string" || item.configJson.length > MAX_CONFIG_LENGTH) return this.json({ error: `[${index}].configJson must be at most ${MAX_CONFIG_LENGTH} characters` }, 400);
            config = CustomFieldHelper.parseConfig(item.configJson);
            if (!config) return this.json({ error: `[${index}].configJson must be a JSON object` }, 400);
          } else config = null;
          configJson = item.configJson;
        }
        if (configJson && configJson.length > MAX_CONFIG_LENGTH) return this.json({ error: `[${index}].config must be at most ${MAX_CONFIG_LENGTH} characters as JSON` }, 400);

        const fieldType = item.fieldType ?? current?.fieldType ?? "text";
        // Adding, changing or removing who may view/edit a field is a settings change, not a people edit.
        if (configJson !== undefined) {
          const before = current ? CustomFieldHelper.fieldPermissions(current) : {};
          const after = CustomFieldHelper.fieldPermissions({ configJson } as CustomField);
          if (!CustomFieldController.samePermissions(before, after) && !admin) return this.json({ error: `[${index}] changing a field's permissions needs Settings Edit` }, 403);
          // So is showing it to members, or letting them change it.
          const memberApp = (current?.config ?? null)?.memberApp;
          if (memberApp !== config?.memberApp && !admin) return this.json({ error: `[${index}] changing what members see in the app needs Settings Edit` }, 403);
        }
        if (config) {
          const problems = CustomFieldHelper.validateConfig(fieldType, config);
          if (problems.length) return this.json({ error: `[${index}] ${problems[0]}`, errors: problems }, 400);
        }

        models.push({
          id: current?.id,
          churchId: au.churchId,
          entityType,
          keyName: item.keyName,
          name: item.name?.trim(),
          fieldType: item.fieldType ?? (current ? undefined : "text"),
          configJson,
          sort: Number.isInteger(item.sort) ? item.sort : undefined,
          archived: typeof item.archived === "boolean" ? item.archived : undefined,
          source: current ? undefined : "ui"
        });
      }

      const saved = [];
      for (const m of models) saved.push(await this.repos.customField.save(m));
      const result = this.repos.customField.convertAllToModel(saved);
      return single ? result[0] : result;
    });
  }

  // Archives by default so values survive; ?purge=true (Settings Edit) deletes the field and every value.
  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const field = this.repos.customField.convertToModel(await this.repos.customField.loadById(au.churchId, id));
      if (!field) return this.json({}, 404);
      if (!Perm.canEditEntity(au, field.entityType)) return this.json({}, 401);
      if (!Perm.canEditField(au, field)) return this.json({ error: `You can't change "${field.name}"` }, 403);
      const admin = au.checkAccess(Permissions.settings.edit);
      const purge = req.query.purge?.toString() === "true";
      const restricted = !!CustomFieldHelper.fieldPermissions(field).view || !!CustomFieldHelper.fieldPermissions(field).edit;
      if ((purge || field.source === "manifest" || restricted) && !admin) return this.json({ error: "Deleting this field needs Settings Edit" }, 403);
      if (purge) {
        await this.repos.customFieldValue.deleteForField(au.churchId, field.entityType, id);
        await this.repos.customField.delete(au.churchId, id);
      } else {
        await this.repos.customField.archive(au.churchId, id);
      }
      return {};
    });
  }
}
