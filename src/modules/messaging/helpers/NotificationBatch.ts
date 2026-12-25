import type { Notification, NotificationPreference, NotificationPreferenceOverride } from "../models/index.js";
import { NotificationCategoryHelper } from "./NotificationCategoryHelper.js";
import { PreferenceGateHelper } from "./PreferenceGateHelper.js";

export function groupByPerson<T extends { personId?: string }>(rows: T[]) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    if (!row.personId) continue;
    const group = groups.get(row.personId);
    if (group) group.push(row);
    else groups.set(row.personId, [row]);
  }
  return groups;
}

export function firstBy<T>(rows: T[], key: (row: T) => string) {
  const result = new Map<string, T>();
  for (const row of rows || []) {
    const id = key(row);
    if (!result.has(id)) result.set(id, row);
  }
  return result;
}

export function partitionEmail(notifications: Notification[], pref: NotificationPreference, overrides: NotificationPreferenceOverride[]) {
  const allowed: Notification[] = [];
  const suppressed: Notification[] = [];
  for (const notification of notifications) {
    const category = notification.category || NotificationCategoryHelper.categoryFor(notification.contentType);
    const gate = PreferenceGateHelper.evaluate(pref.churchId, pref.personId, category, "email", { pref, overrides });
    if (gate.allow) allowed.push(notification);
    else suppressed.push(notification);
  }
  return { allowed, suppressed };
}
