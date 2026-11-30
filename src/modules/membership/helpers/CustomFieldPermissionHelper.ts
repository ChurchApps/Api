import type { AuthenticatedUser } from "@churchapps/apihelper";
import { ENTITY_TYPES, type EntityType } from "@churchapps/customizations";
import { CustomField } from "../models/index.js";
import { CustomFieldHelper } from "./CustomFieldHelper.js";

interface PermissionRef {
  apiName?: string;
  contentType: string;
  action: string;
}

// Content types more than one API defines (GivingApi/ContentApi/MembershipApi.Settings, …).
const AMBIGUOUS_CONTENT_TYPES = new Set(["Settings", "Content", "Services"]);
const API_QUALIFIED_KEY = /^[A-Za-z]+Api_[^_]/;

// The Permissions entries used below, as literals: this helper is imported by list rules, GDPR export and the
// field controllers, and stays free of @churchapps/apihelper at runtime.
const ref = (contentType: string, action: string): PermissionRef => ({ contentType, action });
const P = {
  peopleView: ref("People", "View"),
  peopleEdit: ref("People", "Edit"),
  groupsEdit: ref("Groups", "Edit"),
  groupMembersView: ref("Group Members", "View"),
  groupMembersEdit: ref("Group Members", "Edit"),
  donationsView: ref("Donations", "View"),
  donationsEdit: ref("Donations", "Edit"),
  contentEdit: ref("Content", "Edit"),
  plansEdit: ref("Plans", "Edit"),
  tasksView: ref("Tasks", "View"),
  tasksEdit: ref("Tasks", "Edit"),
  settingsEdit: ref("Settings", "Edit")
};

// Default view/edit permission for custom fields on each object. Mirrors OBJECT_TYPES[*].defaultPermissions
// in @churchapps/customizations (a test keeps the two in step).
export const ENTITY_PERMISSIONS: Record<EntityType, { view: PermissionRef; edit: PermissionRef }> = {
  person: { view: P.peopleView, edit: P.peopleEdit },
  household: { view: P.peopleView, edit: P.peopleEdit },
  group: { view: P.peopleView, edit: P.groupsEdit },
  groupMember: { view: P.groupMembersView, edit: P.groupMembersEdit },
  fund: { view: P.donationsView, edit: P.donationsEdit },
  donation: { view: P.donationsView, edit: P.donationsEdit },
  donationBatch: { view: P.donationsView, edit: P.donationsEdit },
  campaign: { view: P.donationsView, edit: P.donationsEdit },
  event: { view: P.contentEdit, edit: P.contentEdit },
  plan: { view: P.plansEdit, edit: P.plansEdit },
  task: { view: P.tasksView, edit: P.tasksEdit },
  song: { view: P.plansEdit, edit: P.contentEdit },
  campus: { view: P.peopleView, edit: P.settingsEdit }
};

export class CustomFieldPermissionHelper {
  public static isEntityType(value: unknown): value is EntityType {
    return typeof value === "string" && (ENTITY_TYPES as readonly string[]).includes(value);
  }

  /** "MembershipApi.People.Edit" → { apiName, contentType, action }. Content types may contain spaces ("Group Members"). */
  public static parse(permission: string): PermissionRef | null {
    if (typeof permission !== "string") return null;
    const parts = permission.split(".").map((p) => p.trim());
    if (parts.length !== 3 || parts.some((p) => !p)) return null;
    return { apiName: parts[0], contentType: parts[1], action: parts[2] };
  }

  /**
   * Checks a permission string ("MembershipApi.Settings.Edit"). The api-qualified key
   * ("MembershipApi_Settings__Edit") is checked first.
   *
   * Real tokens (JWTs and API keys, see buildPermStrings) only carry bare "<ContentType>__<Action>" keys: the
   * role's apiName never reaches the token, so every module already treats GivingApi/ContentApi/MembershipApi
   * "Settings Edit" alike, as P.settingsEdit does. Those tokens fall back to the bare key, matching
   * the rest of the Api. A token that does carry api-qualified keys gets no bare fallback for the content types
   * several APIs share (Settings, Content, Services), so "AttendanceApi_Settings__Edit" can't pass as
   * "MembershipApi.Settings.Edit". Unparseable strings fail closed.
   */
  public static hasPermission(au: AuthenticatedUser, permission: string | undefined): boolean {
    if (!permission) return true;
    const p = CustomFieldPermissionHelper.parse(permission);
    if (!p) return false;
    if (au.checkAccess(p)) return true;
    if (AMBIGUOUS_CONTENT_TYPES.has(p.contentType) && CustomFieldPermissionHelper.hasApiQualifiedKeys(au)) return false;
    return au.checkAccess({ contentType: p.contentType, action: p.action });
  }

  private static hasApiQualifiedKeys(au: AuthenticatedUser): boolean {
    const keys = (au as unknown as { permissions?: unknown }).permissions;
    return Array.isArray(keys) && keys.some((k) => typeof k === "string" && API_QUALIFIED_KEY.test(k));
  }

  /** The caller must hold every permission in the list (block-level `permissions`). */
  public static hasAll(au: AuthenticatedUser, permissions: unknown): boolean {
    if (!Array.isArray(permissions)) return true;
    return permissions.every((p) => typeof p === "string" && CustomFieldPermissionHelper.hasPermission(au, p));
  }

  public static canViewEntity(au: AuthenticatedUser, entityType: string): boolean {
    if (!CustomFieldPermissionHelper.isEntityType(entityType)) return false;
    return au.checkAccess(ENTITY_PERMISSIONS[entityType].view);
  }

  public static canEditEntity(au: AuthenticatedUser, entityType: string): boolean {
    if (!CustomFieldPermissionHelper.isEntityType(entityType)) return false;
    return au.checkAccess(ENTITY_PERMISSIONS[entityType].edit);
  }

  public static viewableEntityTypes(au: AuthenticatedUser): EntityType[] {
    return ENTITY_TYPES.filter((t) => CustomFieldPermissionHelper.canViewEntity(au, t));
  }

  /** Field-level `config.permissions.view`, on top of the entity's view permission. */
  public static canViewField(au: AuthenticatedUser, field: CustomField): boolean {
    return CustomFieldPermissionHelper.hasPermission(au, CustomFieldHelper.fieldPermissions(field).view);
  }

  /** Field-level `config.permissions.edit` (and view: you can't edit what you can't see). */
  public static canEditField(au: AuthenticatedUser, field: CustomField): boolean {
    const perms = CustomFieldHelper.fieldPermissions(field);
    return CustomFieldPermissionHelper.hasPermission(au, perms.view) && CustomFieldPermissionHelper.hasPermission(au, perms.edit);
  }
}
