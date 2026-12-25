import type { ColumnType } from "kysely";
import type {
  AccessLog, Answer, ApiKey, AssociatedGroup, AuditLog, Batch, Campus, Church, ClientError, Domain, Form,
  FormSubmission, Group, GroupJoinRequest, GroupMember, GroupMemberHistory, Household, JobRun, List, ListMember, LoginAttempt, MemberPermission,
  HouseholdPickupPerson,
  OAuthClient, OAuthCode, OAuthDeviceCode, OAuthRelaySession, OAuthToken,
  PersonField, PersonFieldValue, CustomField, CustomFieldValue, ChurchCustomization,
  Question, Role, RoleMember, RolePermission, Setting, Site, User, UserChurch, UserMfa,
  VisibilityPreference, Webhook, WebhookDelivery
} from "../models/index.js";

type DateInput = Date | string | null;
type PersonDate = ColumnType<Date, DateInput, DateInput>;

/** people table flattens name/contact into columns; rowToModel() restores Person shape. */
export interface PeopleTable {
  id?: string;
  churchId?: string;
  displayName?: string;
  firstName?: string;
  middleName?: string;
  lastName?: string;
  nickName?: string;
  prefix?: string;
  suffix?: string;
  birthDate?: PersonDate;
  gender?: string;
  maritalStatus?: string;
  anniversary?: PersonDate;
  membershipStatus?: string;
  grade?: string;
  school?: string;
  homePhone?: string;
  mobilePhone?: string;
  workPhone?: string;
  email?: string;
  address1?: string;
  address2?: string;
  city?: string;
  state?: string;
  zip?: string;
  photoUpdated?: PersonDate;
  dateAdded?: Date;
  householdId?: string;
  householdRole?: string;
  campusId?: string;
  conversationId?: string;
  optedOut?: boolean;
  smsOptedOut?: boolean;
  disablePrivateMessages?: boolean;
  nametagNotes?: string;
  donorNumber?: string;
  importKey?: string;
  removed?: boolean;
}

export interface MembershipDatabase {
  accessLogs: AccessLog;
  answers: Answer;
  apiKeys: ApiKey;
  associatedGroups: AssociatedGroup;
  auditLogs: AuditLog;
  batches: Batch;
  campuses: Campus;
  churches: Omit<Church, "settings">;
  clientErrors: ClientError;
  domains: Domain;
  forms: Omit<Form, "action" | "questions"> & { removed?: boolean; archived?: boolean };
  formSubmissions: Omit<FormSubmission, "form" | "questions" | "answers">;
  groups: Omit<Group, "labelArray" | "memberCount"> & { removed?: boolean };
  groupMembers: Omit<GroupMember, "person" | "group">;
  groupMemberHistory: GroupMemberHistory;
  groupJoinRequests: Omit<GroupJoinRequest, "person" | "group">;
  households: Household;
  jobRuns: JobRun;
  loginAttempts: LoginAttempt;
  userMfa: UserMfa;
  householdPickupPeople: HouseholdPickupPerson;
  lists: Omit<List, "conditions" | "createdByPersonName" | "rules" | "actions" | "autoRefresh" | "notifyOnChange"> & {
    conditions: string;
    rules?: string;
    actions?: string;
    autoRefresh?: number;
    notifyOnChange?: number;
    dateCreated?: Date;
    dateModified?: Date;
  };
  listMembers: ListMember;
  memberPermissions: Omit<MemberPermission, "personName" | "formName">;
  oAuthClients: OAuthClient;
  oAuthCodes: OAuthCode;
  oAuthDeviceCodes: OAuthDeviceCode;
  oAuthRelaySessions: OAuthRelaySession;
  oAuthTokens: OAuthToken;
  people: PeopleTable;
  personFields: PersonField;
  personFieldValues: PersonFieldValue;
  customFields: Omit<CustomField, "config">;
  customFieldValues: CustomFieldValue;
  churchCustomizations: ChurchCustomization;
  questions: Omit<Question, "showIf"> & { removed?: boolean; showIf?: string | null };
  roles: Role;
  roleMembers: Omit<RoleMember, "user">;
  rolePermissions: RolePermission;
  settings: Setting;
  sites: Site;
  users: Omit<User, "jwt"> & { password?: string };
  userChurches: UserChurch;
  visibilityPreferences: VisibilityPreference;
  webhooks: Omit<Webhook, "events" | "active"> & { events: string; active: number };
  webhookDeliveries: WebhookDelivery;
}
