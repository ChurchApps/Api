import { Repos } from "../repositories/index.js";
import { RepoManager } from "../../../shared/infrastructure/index.js";
import { WorkflowTrigger } from "../models/index.js";
import { ExecutionHelper } from "./ExecutionHelper.js";
import { FilterMatcher } from "./FilterMatcher.js";
import { EventContext } from "./EventContext.js";
import { getMembershipModuleGateway, getGivingModuleGateway, getAttendanceModuleGateway } from "../../../shared/modules/index.js";
import { DONATION_READY } from "../../../shared/events/InternalEventBus.js";

interface Subject {
  type: string;
  id?: string;
  label?: string;
}

// The record published with a triggerable event (person, donation, recurring gift, group member,
// form submission, visit, registration or list member); each event fills only its own fields.
interface TriggerEventPayload {
  id?: string;
  personId?: string;
  displayName?: string;
  membershipStatus?: string;
  gender?: string;
  maritalStatus?: string;
  amount?: number;
  currency?: string;
  donationDate?: string | Date;
  method?: string;
  status?: string;
  groupId?: string;
  name?: string;
  categoryName?: string;
  contentType?: string;
  contentId?: string;
  submittedBy?: string;
  submitterName?: string;
  formName?: string;
  formId?: string;
  visitSessions?: { sessionId?: string }[];
  eventId?: string;
  listId?: string;
  listName?: string;
  interval?: { interval_count?: number | string; interval?: string };
  subscriptionFunds?: { fundId?: string }[];
}

type TriggerFacts = Record<string, unknown>;

// Canonical membership statuses (mirror B1Admin people/helpers/MembershipStatusOptions.ts).
const MEMBERSHIP_STATUS_OPTIONS = [
  { value: "Visitor", label: "Visitor" },
  { value: "Guest", label: "Guest" },
  { value: "Regular Attendee", label: "Regular Attendee" },
  { value: "Member", label: "Member" },
  { value: "Staff", label: "Staff" },
  { value: "Inactive", label: "Inactive" },
  { value: "Deceased", label: "Deceased" }
];

// Recurring gift frequencies, keyed the way the giving form names them (DonationHelper.getInterval).
const FREQUENCY_OPTIONS = [
  { value: "one_week", label: "Weekly" },
  { value: "two_week", label: "Every 2 Weeks" },
  { value: "one_month", label: "Monthly" },
  { value: "three_month", label: "Quarterly" },
  { value: "one_year", label: "Annually" }
];

interface TriggerFieldDef {
  key: string;
  label: string;
  type: "string" | "number" | "date" | "boolean" | "select";
  options?: { value: string; label: string }[];
  optionsSource?: string; // UI loads dynamic options (e.g. "funds", "groups")
}

export interface TriggerEventDef {
  eventType: string;
  label: string;
  recordType: string;
  fields: TriggerFieldDef[];
}

const PERSON_FIELDS: TriggerFieldDef[] = [
  { key: "person.membershipStatus", label: "Membership Status", type: "select", options: MEMBERSHIP_STATUS_OPTIONS },
  { key: "person.gender", label: "Gender", type: "select", options: [{ value: "Male", label: "Male" }, { value: "Female", label: "Female" }] },
  { key: "person.maritalStatus", label: "Marital Status", type: "select", options: [{ value: "Single", label: "Single" }, { value: "Married", label: "Married" }, { value: "Divorced", label: "Divorced" }, { value: "Widowed", label: "Widowed" }] }
];

const GROUP_FIELDS: TriggerFieldDef[] = [
  { key: "group.id", label: "Group", type: "select", optionsSource: "groups" },
  { key: "group.name", label: "Group Name", type: "string" }
];

const SUBSCRIPTION_FUND_FIELD: TriggerFieldDef = { key: "subscriptionFund.fundId", label: "Fund", type: "select", optionsSource: "funds" };

// The triggerable events. Each lists the fields a condition may reference; the
// resolve() switch below must produce a matching fact for each key.
const EVENT_DEFS: TriggerEventDef[] = [
  { eventType: "person.created", label: "Person · Created", recordType: "person", fields: PERSON_FIELDS },
  { eventType: "person.updated", label: "Person · Updated", recordType: "person", fields: PERSON_FIELDS },
  {
    eventType: "donation.created",
    label: "Donation · Created",
    recordType: "donation",
    fields: [
      { key: "donation.amount", label: "Amount", type: "number" },
      { key: "donation.method", label: "Method", type: "string" },
      { key: "donation.isFirstTime", label: "First-Time Donor", type: "select", options: [{ value: "true", label: "Yes" }, { value: "false", label: "No" }] },
      { key: "person.membershipStatus", label: "Donor Membership Status", type: "select", options: MEMBERSHIP_STATUS_OPTIONS },
      { key: "fundDonation.fundId", label: "Fund", type: "select", optionsSource: "funds" }
    ]
  },
  {
    eventType: "subscription.created",
    label: "Recurring gift · Created",
    recordType: "subscription",
    fields: [
      { key: "subscription.amount", label: "Amount", type: "number" },
      SUBSCRIPTION_FUND_FIELD,
      { key: "subscription.frequency", label: "Frequency", type: "select", options: FREQUENCY_OPTIONS }
    ]
  },
  { eventType: "subscription.cancelled", label: "Recurring gift · Stopped", recordType: "subscription", fields: [SUBSCRIPTION_FUND_FIELD] },
  { eventType: "subscription.paused", label: "Recurring gift · Paused", recordType: "subscription", fields: [SUBSCRIPTION_FUND_FIELD] },
  { eventType: "group.member.added", label: "Group · Member Joined", recordType: "group", fields: GROUP_FIELDS },
  { eventType: "group.member.removed", label: "Group · Member Left", recordType: "group", fields: GROUP_FIELDS },
  { eventType: "group.member.requested", label: "Group · Join Requested", recordType: "group", fields: GROUP_FIELDS },
  {
    eventType: "group.created",
    label: "Group · Created",
    recordType: "group",
    fields: [
      { key: "group.name", label: "Group Name", type: "string" },
      { key: "group.categoryName", label: "Category", type: "string" }
    ]
  },
  {
    eventType: "form.submission.created",
    label: "Form · Submitted",
    recordType: "form",
    fields: [
      { key: "formSubmission.formId", label: "Form", type: "select", optionsSource: "forms" },
      { key: "person.membershipStatus", label: "Submitter Membership Status", type: "select", options: MEMBERSHIP_STATUS_OPTIONS }
    ]
  },
  {
    eventType: "attendance.recorded",
    label: "Check-In · Recorded",
    recordType: "attendance",
    fields: [
      { key: "group.id", label: "Group", type: "select", optionsSource: "groups" },
      { key: "person.membershipStatus", label: "Membership Status", type: "select", options: MEMBERSHIP_STATUS_OPTIONS }
    ]
  },
  {
    eventType: "registration.created",
    label: "Event · Registration Created",
    recordType: "registration",
    fields: [
      { key: "registration.eventId", label: "Event", type: "select", optionsSource: "events" },
      { key: "person.membershipStatus", label: "Registrant Membership Status", type: "select", options: MEMBERSHIP_STATUS_OPTIONS }
    ]
  },
  {
    eventType: "registration.cancelled",
    label: "Event · Registration Cancelled",
    recordType: "registration",
    fields: [
      { key: "registration.eventId", label: "Event", type: "select", optionsSource: "events" },
      { key: "person.membershipStatus", label: "Registrant Membership Status", type: "select", options: MEMBERSHIP_STATUS_OPTIONS }
    ]
  },
  {
    eventType: "list.member.added",
    label: "List · Member Added",
    recordType: "list",
    fields: [
      { key: "list.id", label: "List", type: "select", optionsSource: "lists" },
      { key: "list.name", label: "List Name", type: "string" }
    ]
  },
  {
    eventType: "list.member.removed",
    label: "List · Member Removed",
    recordType: "list",
    fields: [
      { key: "list.id", label: "List", type: "select", optionsSource: "lists" },
      { key: "list.name", label: "List Name", type: "string" }
    ]
  }
];

export class EventTriggerHelper {
  private static cache = new Map<string, { types: Set<string>; expires: number }>();
  private static TTL_MS = 60000;

  public static invalidate(churchId: string): void {
    EventTriggerHelper.cache.delete(churchId);
  }

  // statusOptions (the church's full membership status list) replaces the built-in pick-list when given.
  public static fieldDefs(statusOptions?: { value: string; label: string }[]): TriggerEventDef[] {
    if (!statusOptions || statusOptions.length <= MEMBERSHIP_STATUS_OPTIONS.length) return EVENT_DEFS;
    return EVENT_DEFS.map((d) => ({
      ...d,
      fields: d.fields.map((f) => (f.key === "person.membershipStatus" ? { ...f, options: statusOptions } : f))
    }));
  }

  // Subscribed to InternalEventBus. Wrapped in try/catch — the doing module may
  // not be booted in this process, and a trigger failure must never break the write.
  public static async onEvent(churchId: string, busEvent: string, payload: unknown): Promise<void> {
    try {
      if (!churchId || !payload) return;
      // A gift that got its donor, or was paid, after it was saved starts Donation · Created triggers then.
      const event = busEvent === DONATION_READY ? "donation.created" : busEvent;
      const repos = await RepoManager.getRepos<Repos>("doing");
      const types = await EventTriggerHelper.eventTypesForChurch(churchId, repos);
      if (!types.has(event)) return; // cheap cached gate

      const triggers = (await repos.workflowTrigger.loadByEventType(churchId, event)) as WorkflowTrigger[];
      if (triggers.length === 0) return;

      // Most events resolve to one subject; some (e.g. multi-person form posts) to several.
      // Bus payloads are untyped records; form submissions may also arrive as an array (handled in resolve).
      const record = payload as TriggerEventPayload;
      const resolved = await EventTriggerHelper.resolve(churchId, event, record);
      const context = EventTriggerHelper.eventContext(event, record);
      for (const { subject, facts } of resolved) {
        for (const t of triggers) {
          if (!t.workflowId) continue;
          if (!FilterMatcher.matches(facts, FilterMatcher.parseConditions(t.conditions))) continue;
          if (FilterMatcher.toBool(t.oncePerSubject) && subject.id
            && (await ExecutionHelper.existingCardForSubject({ ...t, churchId }, subject.type, subject.id, repos))) continue;
          if (subject.type === "person" && subject.id && !subject.label) {
            const people = await getMembershipModuleGateway().loadPeople(churchId, [subject.id]);
            subject.label = people[0]?.displayName;
          }
          // Records the execution and creates the card; failures land in history + retry.
          await ExecutionHelper.startAndAttempt(t, subject, event, repos, context);
        }
      }
    } catch {
      // doing not reachable / transient — never break the originating write
    }
  }

  // What the card keeps of the triggering record, for the gift merge fields in its emails and texts.
  private static eventContext(event: string, payload: TriggerEventPayload): EventContext | undefined {
    if (event !== "donation.created") return undefined;
    return { type: event, donationId: payload.id, amount: payload.amount, currency: payload.currency, donationDate: payload.donationDate, method: payload.method };
  }

  // Per-record-type logic: load related records (cross-module via gateways), then
  // return the card subject(s) + a flat facts map. One case per event; [] = no subject.
  // Not private so tests can spy on it; treat as internal.
  static async resolve(churchId: string, event: string, payload: TriggerEventPayload): Promise<{ subject: Subject; facts: TriggerFacts }[]> {
    switch (event) {
      case "person.created":
      case "person.updated":
        return [
          {
            subject: { type: "person", id: payload.id, label: payload.displayName },
            facts: {
              "person.membershipStatus": payload.membershipStatus,
              "person.gender": payload.gender,
              "person.maritalStatus": payload.maritalStatus
            }
          }
        ];

      case "donation.created": {
        if (!payload.personId) return []; // anonymous donation has no subject
        // A pending bank payment or a declined card is not a gift yet; the trigger starts once it completes.
        if (payload.status && payload.status !== "complete") return [];
        const person = await getMembershipModuleGateway().loadPerson(churchId, payload.personId);
        const funds = await getGivingModuleGateway().loadFundDonations(churchId, payload.id);
        const donationCount = await getGivingModuleGateway().loadDonationCountForPerson(churchId, payload.personId);
        return [
          {
            subject: { type: "person", id: payload.personId },
            facts: {
              "donation.amount": payload.amount,
              "donation.method": payload.method,
              "donation.isFirstTime": donationCount <= 1 ? "true" : "false",
              "person.membershipStatus": person?.membershipStatus,
              "fundDonation.fundId": funds.map((f) => f.fundId)
            }
          }
        ];
      }

      case "subscription.created":
        if (!payload.personId) return []; // a recurring gift with no donor has no subject
        return [
          {
            subject: { type: "person", id: payload.personId },
            facts: {
              "subscription.amount": payload.amount,
              "subscriptionFund.fundId": (payload.subscriptionFunds || []).map((f) => f.fundId),
              "subscription.frequency": EventTriggerHelper.frequencyKey(payload.interval)
            }
          }
        ];

      case "subscription.cancelled":
      case "subscription.paused":
        if (!payload.personId) return [];
        return [
          {
            subject: { type: "person", id: payload.personId },
            facts: { "subscriptionFund.fundId": (payload.subscriptionFunds || []).map((f) => f.fundId) }
          }
        ];

      case "group.member.added":
      case "group.member.removed":
      case "group.member.requested": {
        const group = await getMembershipModuleGateway().loadGroup(churchId, payload.groupId);
        return [
          {
            subject: { type: "person", id: payload.personId },
            facts: { "group.id": payload.groupId, "group.name": group?.name }
          }
        ];
      }

      case "group.created":
        return [
          {
            subject: { type: "group", id: payload.id, label: payload.name },
            facts: { "group.name": payload.name, "group.categoryName": payload.categoryName }
          }
        ];

      case "form.submission.created": {
        // payload is a submission (or, defensively, an array of them). The subject is
        // the person the submission is about (contentType "person"), falling back to
        // the logged-in submitter, then to the submission itself for anonymous posts.
        const subs: TriggerEventPayload[] = Array.isArray(payload) ? payload : [payload];
        const out: { subject: Subject; facts: TriggerFacts }[] = [];
        for (const sub of subs) {
          const personId = sub?.contentType === "person" && sub.contentId ? sub.contentId : sub?.submittedBy;
          const subject: Subject = personId
            ? { type: "person", id: personId }
            : { type: "formSubmission", id: sub?.id, label: String(sub?.submitterName || sub?.formName || "Form submission").slice(0, 45) };
          if (!subject.id) continue;
          const person = personId ? await getMembershipModuleGateway().loadPerson(churchId, personId) : null;
          out.push({ subject, facts: { "formSubmission.formId": sub.formId, "person.membershipStatus": person?.membershipStatus } });
        }
        return out;
      }

      case "attendance.recorded": {
        // payload is a Visit; the group can live on the visit itself (group check-in)
        // or on the sessions of its visitSessions (service check-in).
        if (!payload.personId) return [];
        const groupIds = new Set<string>();
        if (payload.groupId) groupIds.add(payload.groupId);
        const sessionIds = (payload.visitSessions || []).map((vs) => vs?.sessionId).filter(Boolean);
        if (sessionIds.length > 0) {
          const fromSessions = await getAttendanceModuleGateway().loadSessionGroupIds(churchId, sessionIds);
          fromSessions.forEach((id) => groupIds.add(id));
        }
        const person = await getMembershipModuleGateway().loadPerson(churchId, payload.personId);
        return [
          {
            subject: { type: "person", id: payload.personId },
            facts: { "group.id": Array.from(groupIds), "person.membershipStatus": person?.membershipStatus }
          }
        ];
      }

      case "registration.created":
      case "registration.cancelled": {
        if (!payload.personId) return [];
        const person = await getMembershipModuleGateway().loadPerson(churchId, payload.personId);
        return [
          {
            subject: { type: "person", id: payload.personId },
            facts: { "registration.eventId": payload.eventId, "person.membershipStatus": person?.membershipStatus }
          }
        ];
      }

      case "list.member.added":
      case "list.member.removed":
        if (!payload.personId) return [];
        return [
          {
            subject: { type: "person", id: payload.personId },
            facts: { "list.id": payload.listId, "list.name": payload.listName }
          }
        ];

      default:
        return [];
    }
  }

  // { interval_count: 2, interval: "week" } -> "two_week", matching FREQUENCY_OPTIONS.
  static frequencyKey(interval?: { interval_count?: number | string; interval?: string }): string | undefined {
    if (!interval?.interval) return undefined;
    const count = Math.floor(Number(interval.interval_count) || 1);
    const word = ({ 1: "one", 2: "two", 3: "three" } as Record<number, string>)[count] || String(count);
    return word + "_" + interval.interval;
  }

  // Not private so tests can spy on it; treat as internal.
  static async eventTypesForChurch(churchId: string, repos: Repos): Promise<Set<string>> {
    const entry = EventTriggerHelper.cache.get(churchId);
    if (entry && entry.expires > Date.now()) return entry.types;
    const types = new Set(await repos.workflowTrigger.loadEventTypesForChurch(churchId));
    EventTriggerHelper.cache.set(churchId, { types, expires: Date.now() + EventTriggerHelper.TTL_MS });
    return types;
  }
}
