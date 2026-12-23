// A migrated church with no recent activity starts with a list of background
// queries that can match its snapshot. A write invalidates the entire list.
// Unrecognized jobs and churches without a marker always run normally.
export const scanTables = {
  escalateDelivery: ["messaging.notifications"],
  individualEmails: ["messaging.notifications"],
  dailyEmails: ["messaging.notifications"],
  approvalDigests: ["content.eventBookings"],
  automationRetries: ["doing.automationExecutions"],
  workflowSnoozed: ["doing.tasks", "doing.assignments"],
  workflowOverdue: ["doing.tasks"],
  scheduledRules: ["doing.workflowTriggers"],
  scanReminders: ["messaging.reminderDefinitions", "messaging.reminderOccurrences"],
  expandReminders: ["messaging.reminderDefinitions", "messaging.reminderOccurrences"],
  remindGroupAttendance: ["membership.groups"],
  advanceRecurringServices: ["content.streamingServices"],
  refreshAutoLists: ["membership.lists"],
  gradePromotions: ["membership.settings"],
  screenReadiness: ["membership.settings"],
  purgeAutomationExecutions: ["doing.automationExecutions"],
  purgeAuditLogs: ["membership.auditLogs"],
  dunningEmails: ["giving.donations", "giving.subscriptions"],
  scheduledNotifications: ["messaging.scheduledNotifications"],
  owned: ["membership.webhookDeliveries", "membership.domains", "membership.webhooks"],
  webhookDeliveries: ["membership.webhookDeliveries"],
  feedback: ["messaging.deliveryLogs"],
  gateway: ["giving.gateways"],
  songs: ["content.songs"],
  settings: ["content.settings"]
};

// Invalidate negative job results when these source tables change.
export const emptyScanTables: Record<string, string[]> = {
  webhookDeliveries: ["membership.webhookDeliveries"],
  workflowSnoozed: ["doing.tasks", "doing.assignments"],
  scanReminders: ["messaging.reminderDefinitions", "messaging.reminderOccurrences"],
  scheduledNotifications: ["messaging.scheduledNotifications"],
  escalateDelivery: ["messaging.notifications"],
  individualEmails: ["messaging.notifications"],
  screenReadiness: ["membership.settings"],
  // The nightly scans, indexed by nightlyIndex.ts.
  expandReminders: ["messaging.reminderDefinitions"],
  remindGroupAttendance: ["membership.groups"],
  advanceRecurringServices: ["content.streamingServices"],
  refreshAutoLists: ["membership.lists"],
  gradePromotions: ["membership.settings"],
  dunningEmails: ["giving.donations"],
  dailyEmails: ["messaging.notifications"],
  workflowOverdue: ["doing.tasks"],
  // A new row is far too young to purge, so writes never add work here.
  purgeAutomationExecutions: [],
  purgeAuditLogs: []
};

export const emptyScanCacheSeconds: Record<string, number> = {
  webhookDeliveries: 30 * 60,
  workflowSnoozed: 6 * 60 * 60,
  scanReminders: 6 * 60 * 60,
  scheduledNotifications: 6 * 60 * 60,
  escalateDelivery: 6 * 60 * 60,
  individualEmails: 6 * 60 * 60,
  screenReadiness: 6 * 60 * 60
};
