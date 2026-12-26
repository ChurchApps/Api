import { AuthenticatedUser } from "@churchapps/apihelper";
import { BaseController } from "../../../shared/infrastructure/index.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";
import { TaskAuth } from "../../../shared/helpers/TaskAuth.js";
import { Repos } from "../repositories/index.js";
import { Conversation } from "../models/index.js";

// The event fields the notes gate reads (the content gateway hands back the raw event row).
interface EventNotesRef {
  groupId?: string;
  notesViewRole?: string;
  notesPostRole?: string;
}

// The event fields the request-discussion gate reads.
interface EventRequestRef {
  approvalStatus?: string | null;
  requestedBy?: string | null;
}

const PUBLIC_ANON_CONTENT_TYPES = new Set(["streamingLive", "freeshow"]);

// Types with their own read/post gate. The gates compare exact strings, but conversations.contentType
// compares case- and accent-insensitively, so another spelling would load these rows past their gate.
const GATED_CONTENT_TYPES = [
  "person", "personConfidential", "groupNote", "eventNote", "eventRequest", "group", "groupAnnouncement", "streamingLiveHost", "privateMessage", "workflowCard", "task"
];
const foldType = (contentType: string) => contentType.normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();
const GATED_FOLDED = new Map(GATED_CONTENT_TYPES.map((t) => [foldType(t), t]));

export class MessagingBaseController extends BaseController {
  public repos: Repos;

  constructor() {
    super("messaging");
  }

  // True for a spelling of a gated type that is not the type itself ("Person", "eventrequest ").
  protected isMisspelledGatedType(contentType?: string) {
    if (typeof contentType !== "string") return false;
    const canonical = GATED_FOLDED.get(foldType(contentType));
    return !!canonical && canonical !== contentType;
  }

  protected isPersonNote(contentType?: string) {
    return contentType === "person" || contentType === "personConfidential";
  }

  protected canViewPersonNotes(au: AuthenticatedUser, contentType?: string) {
    if (!au) return false;
    return contentType === "personConfidential"
      ? au.checkAccess(Permissions.people.viewConfidentialNotes)
      : au.checkAccess(Permissions.people.edit);
  }

  // Leader-only notes on a group (ChurchAppsSupport#1199). Not a feed: members and staff never see them.
  protected isGroupNote(contentType?: string) {
    return contentType === "groupNote";
  }

  protected canUseGroupNotes(au: AuthenticatedUser, groupId?: string) {
    return !!groupId && !!au?.leaderGroupIds?.includes(groupId);
  }

  protected isEventNote(contentType?: string) {
    return contentType === "eventNote";
  }

  // Each event picks who may view and who may post its notes: staff (default), the event group's
  // leaders, or all its members. Calendar staff always qualify.
  protected async canUseEventNotes(au: AuthenticatedUser, eventId: string | undefined, mode: "view" | "post"): Promise<boolean> {
    if (!eventId || !au?.churchId) return false;
    if (au.checkAccess(Permissions.content.edit) || au.checkAccess(Permissions.calendars.admin)) return true;
    const { getContentModuleGateway } = await import("../../../shared/modules/ContentModuleGateway.js");
    const event = await getContentModuleGateway().loadEvent(au.churchId, eventId);
    return this.eventRoleAllows(au, event, mode);
  }

  protected eventRoleAllows(au: AuthenticatedUser, event: EventNotesRef, mode: "view" | "post"): boolean {
    if (!event?.groupId) return false;
    const role = (mode === "view" ? event.notesViewRole : event.notesPostRole) || "staff";
    const isLeader = !!au.leaderGroupIds?.includes(event.groupId);
    if (role === "leaders") return isLeader;
    if (role === "members") return isLeader || !!au.groupIds?.includes(event.groupId);
    return false;
  }

  // Discussion between calendar staff and the person who requested an event (ChurchAppsSupport#1676).
  // Kept apart from eventNote so staff notes on the same event never reach the requester.
  protected isEventRequest(contentType?: string) {
    return contentType === "eventRequest";
  }

  protected isCalendarStaff(au: AuthenticatedUser) {
    return !!au?.checkAccess(Permissions.content.edit) || !!au?.checkAccess(Permissions.calendars.admin);
  }

  // Reading and posting share one rule: calendar staff, or the requester of an event that is a request.
  protected async canUseEventRequest(au: AuthenticatedUser, eventId?: string): Promise<boolean> {
    if (!eventId || !au?.churchId) return false;
    if (this.isCalendarStaff(au)) return true;
    if (!au.personId) return false;
    const { getContentModuleGateway } = await import("../../../shared/modules/ContentModuleGateway.js");
    const event: EventRequestRef | null = await getContentModuleGateway().loadEvent(au.churchId, eventId);
    return !!event?.approvalStatus && event.requestedBy === au.personId;
  }

  protected isNote(contentType?: string) {
    return this.isPersonNote(contentType) || this.isGroupNote(contentType) || this.isEventNote(contentType);
  }

  // Read/post gate shared by every note type.
  protected async canUseNotes(au: AuthenticatedUser, conv: { contentType?: string; contentId?: string }, mode: "view" | "post"): Promise<boolean> {
    if (this.isPersonNote(conv.contentType)) return this.canViewPersonNotes(au, conv.contentType);
    if (this.isGroupNote(conv.contentType)) return this.canUseGroupNotes(au, conv.contentId);
    if (this.isEventNote(conv.contentType)) return this.canUseEventNotes(au, conv.contentId, mode);
    return false;
  }

  protected isAnonPublicConversation(conv: { contentType?: string; allowAnonymousPosts?: boolean; visibility?: string }) {
    return !!conv
      && PUBLIC_ANON_CONTENT_TYPES.has(conv.contentType || "")
      && conv.allowAnonymousPosts === true
      && conv.visibility === "public";
  }

  // actionWrapper does NOT reject unauthenticated callers — CustomBaseController hands the action an
  // empty AuthenticatedUser (churchId "", id "") when there is no JWT. Any handler that trusts
  // au.churchId has to assert a real principal itself.
  protected isAuthenticated(au?: { id?: string; churchId?: string }) {
    return !!(au && au.id && au.churchId);
  }

  // Who may write into a group's chat feeds (posting, or seeding the conversation row). Stricter than
  // reading/reacting: members only, announcements are leader-only, and each feed honors the group's
  // per-feed toggle (ChurchAppsSupport#1054). Staff with content.edit moderate anywhere.
  protected async canPostToGroupFeed(au: AuthenticatedUser, contentType: string, contentId?: string): Promise<boolean> {
    if (au?.checkAccess(Permissions.content.edit)) return true;
    if (!contentId || !au?.groupIds?.includes(contentId)) return false;
    if (contentType === "groupAnnouncement" && !au.leaderGroupIds?.includes(contentId)) return false;
    // Lazy import: the gateway chain pulls in DB/env modules the unit-test harness doesn't stub.
    const { getMembershipModuleGateway } = await import("../../../shared/modules/MembershipModuleGateway.js");
    const group = await getMembershipModuleGateway().loadGroup(au.churchId, contentId);
    if (!group) return false;
    return this.feedEnabled(contentType === "groupAnnouncement" ? group.announcementsEnabled : group.discussionsEnabled);
  }

  // loadGroup hands back the raw row, so a toggle may arrive as a boolean, a 0/1 number, or be
  // missing entirely (pre-migration rows). Only an explicit off value disables the feed.
  private feedEnabled(value: unknown): boolean {
    if (value === undefined || value === null) return true;
    return !(value === false || value === 0 || value === "0");
  }

  protected isGroupFeed(contentType?: string) {
    return contentType === "group" || contentType === "groupAnnouncement";
  }

  protected isSameChurch(au: { id?: string; churchId?: string }, churchId: string) {
    return this.isAuthenticated(au) && !!churchId && au.churchId === churchId;
  }

  // Content-type level gate for routes that authorize before the conversation row exists (or before it
  // is loaded). Mirrors canReadConversation minus the row-level checks.
  protected async canReadContent(au: AuthenticatedUser, contentType: string, contentId: string): Promise<boolean> {
    if (this.isMisspelledGatedType(contentType)) return false;
    if (this.isNote(contentType)) return this.canUseNotes(au, { contentType, contentId }, "view");
    if (this.isEventRequest(contentType)) return this.canUseEventRequest(au, contentId);
    if (au?.checkAccess(Permissions.content.edit)) return true;
    if (contentType === "group" || contentType === "groupAnnouncement") {
      return !!contentId && (!!au?.groupIds?.includes(contentId) || !!au?.leaderGroupIds?.includes(contentId));
    }
    if (contentType === "streamingLiveHost") return !!au?.checkAccess(Permissions.chat.host);
    if (contentType === "workflowCard" || contentType === "task") return this.canUseWorkflowCard(au, contentId);
    return true;
  }

  // Single read gate for every messaging route: anonymous public livestream rooms are open, person
  // notes run through the notes RBAC, and everything else needs same-church plus the per-type rule.
  protected async canReadConversation(au: AuthenticatedUser, conv: Conversation): Promise<boolean> {
    if (!conv) return false;
    if (this.isAnonPublicConversation(conv)) return true;
    if (!this.isSameChurch(au, conv.churchId)) return false;
    if (this.isNote(conv.contentType)) return this.canUseNotes(au, conv, "view");
    if (this.isEventRequest(conv.contentType)) return this.canUseEventRequest(au, conv.contentId);
    // Ahead of the staff rule: private messages are only for the two people in them.
    if (conv.contentType === "privateMessage") return this.isPrivateMessageParticipant(au, conv);
    if (au.checkAccess(Permissions.content.edit)) return true;
    if (conv.contentType === "group" || conv.contentType === "groupAnnouncement") {
      return !!conv.contentId && (!!au.groupIds?.includes(conv.contentId) || !!au.leaderGroupIds?.includes(conv.contentId));
    }
    if (conv.contentType === "streamingLiveHost") return !!au.checkAccess(Permissions.chat.host);
    if (conv.contentType === "workflowCard" || conv.contentType === "task") return this.canUseWorkflowCard(au, conv.contentId);
    return true;
  }

  // Clients set a DM conversation's contentId to a person id, not the privateMessages row id, so find the
  // pair by the conversation itself; fall back to contentId for rows that were keyed that way.
  protected async isPrivateMessageParticipant(au: AuthenticatedUser, conv: Conversation): Promise<boolean> {
    const pm = ((conv.id ? await this.repos.privateMessage.loadByConversationId(au.churchId, conv.id) : null)
      ?? (conv.contentId ? await this.repos.privateMessage.loadById(au.churchId, conv.contentId) : null));
    return !!pm && (pm.fromPersonId === au.personId || pm.toPersonId === au.personId);
  }

  // Card and plain-task notes: anyone who can open the task (tasks.view, or tied to it as person or group) can read and write on it.
  protected async canUseWorkflowCard(au: AuthenticatedUser, taskId: string): Promise<boolean> {
    if (!taskId || !au?.churchId) return false;
    const { getDoingModuleGateway } = await import("../../../shared/modules/DoingModuleGateway.js");
    const task = await getDoingModuleGateway().loadTask(au.churchId, taskId);
    return !!task && TaskAuth.canViewTask(au, task);
  }
}
