import { controller, httpGet, httpPost, httpDelete, requestParam } from "inversify-express-utils";
import express from "express";
import { MessagingBaseController } from "./MessagingBaseController.js";
import { Conversation, Message, MessageReaction } from "../models/index.js";
import { ArrayHelper, AuthenticatedUser, EncryptionHelper } from "@churchapps/apihelper";
import { DeliveryHelper } from "../helpers/DeliveryHelper.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";
import { TaskAuth } from "../../../shared/helpers/TaskAuth.js";

const contentRoom = (contentType?: string, contentId?: string) =>
  contentType && contentId ? `content-${contentType}-${contentId}` : null;

// Notes page sections and the conversation content types each one lists.
const NOTE_SECTIONS: Record<string, string[]> = {
  people: ["person", "personConfidential"],
  groups: ["groupNote"],
  events: ["eventNote"],
  workflows: ["workflowCard"]
};

// One row of ConversationRepo.loadNotesFeed (a note message joined to its conversation).
interface NoteFeedRow {
  messageId: string;
  conversationId: string;
  contentType: string;
  contentId: string;
  personId: string;
  displayName: string;
  timeSent: Date;
  content: string;
}

interface NoteFeedItem extends NoteFeedRow {
  sourceName: string;
  parentId?: string;
}

interface ReactionSummary { emoji: string; count: number; mine: boolean }

// Raw rows the content/doing gateways hand back; only the fields the notes feed reads.
interface NoteEventSource { title?: string; groupId?: string; notesViewRole?: string; notesPostRole?: string }
interface NoteTaskSource {
  title?: string;
  workflowId?: string;
  associatedWithType?: string;
  associatedWithId?: string;
  createdByType?: string;
  createdById?: string;
  assignedToType?: string;
  assignedToId?: string;
}

@controller("/messaging/conversations")
export class ConversationController extends MessagingBaseController {
  private async appendMessages(conversations: Conversation[], churchId: string) {
    if (conversations?.length > 0) {
      const postIds: string[] = [];
      conversations.forEach((c: Conversation) => {
        if (c && c.firstPostId && postIds.indexOf(c.firstPostId) === -1) postIds.push(c.firstPostId);
        if (c && c.lastPostId && postIds.indexOf(c.lastPostId) === -1) postIds.push(c.lastPostId);
        if (c) c.messages = [];
      });

      if (postIds.length > 0) {
        const posts = await this.repos.message.loadByIds(churchId, postIds);
        conversations.forEach((c: Conversation) => {
          if (c && c.firstPostId) {
            const message = ArrayHelper.getOne(posts, "id", c.firstPostId);
            if (message) c.messages.push(message);
          }
          if (c && c.lastPostId && c.lastPostId !== c.firstPostId) {
            const message = ArrayHelper.getOne(posts, "id", c.lastPostId);
            if (message) c.messages.push(message);
          }
        });
      }
      conversations.forEach((c: Conversation) => {
        if (c) {
          c.firstPostId = undefined;
          c.lastPostId = undefined;
        }
      });
    }
  }

  @httpGet("/timeline/ids")
  public async getTimelineByIds(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const ids = (req.query.ids || "").toString().split(",").filter(Boolean);
      let result = (await this.repos.conversation.loadByIds(au.churchId, ids)) as Conversation[];
      if (result && Array.isArray(result)) {
        const readable: Conversation[] = [];
        for (const c of result) if (await this.canReadConversation(au, c)) readable.push(c);
        result = readable;
        await this.appendMessages(result, au.churchId);
      }
      return result || [];
    });
  }

  // Message counts for event request discussions (ChurchAppsSupport#1676), so the approvals inbox and
  // My Requests can show which requests have one without a call per row.
  @httpGet("/eventRequests/counts")
  public async eventRequestCounts(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.isAuthenticated(au)) return this.json([], 401);
      let eventIds = Array.from(new Set((req.query.eventIds || "").toString().split(",").filter(Boolean))).slice(0, 200);
      if (!this.isCalendarStaff(au)) {
        const own: string[] = [];
        for (const id of eventIds) if (await this.canUseEventRequest(au, id)) own.push(id);
        eventIds = own;
      }
      const rows = await this.repos.conversation.loadCountsForContent(au.churchId, "eventRequest", eventIds);
      // Newest first, so a request that somehow has two threads reports the one the clients open.
      const seen = new Set<string>();
      const result: { eventId: string; conversationId: string; postCount: number }[] = [];
      for (const row of rows) {
        if (seen.has(row.contentId)) continue;
        seen.add(row.contentId);
        result.push({ eventId: row.contentId, conversationId: row.id, postCount: Number(row.postCount) || 0 });
      }
      return result;
    });
  }

  // Notes page (ChurchAppsSupport#1334): newest notes of one section across every record. Each note
  // still passes the rule its own type already enforces, so nobody sees a note they couldn't open.
  @httpGet("/notes/feed")
  public async notesFeed(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.isAuthenticated(au)) return this.json({}, 401);
      const section = (req.query.section || "").toString();
      if (!NOTE_SECTIONS[section]) return this.json({}, 400);
      const limit = Math.min(Math.max(parseInt((req.query.limit as string) || "25", 10) || 25, 1), 100);
      let before = this.parseNotesCursor((req.query.before || "").toString());

      let contentTypes = NOTE_SECTIONS[section];
      let contentIds: string[] | null = null;
      if (section === "people") contentTypes = contentTypes.filter((t) => this.canViewPersonNotes(au, t));
      if (section === "groups") contentIds = au.leaderGroupIds || [];

      const sources = new Map<string, { allowed: boolean; name?: string; parentId?: string }>();
      const notes: NoteFeedItem[] = [];
      let exhausted = false;
      // Rows the caller can't see are dropped after the query, so keep reading until the page is full.
      for (let batch = 0; batch < 5 && notes.length < limit && !exhausted; batch++) {
        const rows: NoteFeedRow[] = await this.repos.conversation.loadNotesFeed(au.churchId, contentTypes, contentIds, before, limit * 2);
        if (rows.length < limit * 2) exhausted = true;
        if (rows.length === 0) break;
        await this.loadNoteSources(au, section, rows, sources);
        for (const row of rows) {
          before = { timeSent: row.timeSent, id: row.messageId };
          const source = sources.get(row.contentId);
          if (!source?.allowed) continue;
          notes.push({ ...row, content: (row.content || "").length > 300 ? row.content.substring(0, 300) + "…" : row.content, sourceName: source.name || "", parentId: source.parentId });
          if (notes.length === limit) break;
        }
      }
      // A full page resumes after its last note; a short page that ran out of batches resumes after the last row read.
      const last = notes[notes.length - 1];
      const cursorAt = notes.length === limit ? { timeSent: last.timeSent, id: last.messageId } : (exhausted ? null : before);
      return { notes, cursor: cursorAt ? new Date(cursorAt.timeSent).toISOString() + "|" + cursorAt.id : null };
    });
  }

  private parseNotesCursor(value: string) {
    const [time, id] = value.split("|");
    const timeSent = new Date(time);
    return id && !isNaN(timeSent.getTime()) ? { timeSent, id } : null;
  }

  // Looks up each new source once per request: whether the caller may see its notes, its display name,
  // and the parent the client links through (an event's group, a card's workflow).
  private async loadNoteSources(au: AuthenticatedUser, section: string, rows: NoteFeedRow[], sources: Map<string, { allowed: boolean; name?: string; parentId?: string }>) {
    const ids = Array.from(new Set(rows.map((r) => r.contentId))).filter((id) => !sources.has(id));
    if (ids.length === 0) return;
    if (section === "people") {
      const { getMembershipModuleGateway } = await import("../../../shared/modules/MembershipModuleGateway.js");
      const people = await getMembershipModuleGateway().loadPeople(au.churchId, ids);
      // loadPeople skips removed people, so notes left on a deleted or merged-away person drop out instead of showing "(unknown)".
      ids.forEach((id) => { const person = people.find((p) => p.id === id); sources.set(id, { allowed: !!person, name: person?.displayName }); });
    } else if (section === "groups") {
      const { getMembershipModuleGateway } = await import("../../../shared/modules/MembershipModuleGateway.js");
      for (const id of ids) {
        const group = await getMembershipModuleGateway().loadGroup(au.churchId, id);
        sources.set(id, { allowed: this.canUseGroupNotes(au, id), name: group?.name });
      }
    } else if (section === "events") {
      const { getContentModuleGateway } = await import("../../../shared/modules/ContentModuleGateway.js");
      const isCalendarStaff = au.checkAccess(Permissions.content.edit) || au.checkAccess(Permissions.calendars.admin);
      for (const id of ids) {
        const event: NoteEventSource = await getContentModuleGateway().loadEvent(au.churchId, id);
        sources.set(id, { allowed: !!event && (isCalendarStaff || this.eventRoleAllows(au, event, "view")), name: event?.title, parentId: event?.groupId });
      }
    } else if (section === "workflows") {
      const { getDoingModuleGateway } = await import("../../../shared/modules/DoingModuleGateway.js");
      for (const id of ids) {
        const task: NoteTaskSource = await getDoingModuleGateway().loadTask(au.churchId, id);
        sources.set(id, { allowed: !!task && TaskAuth.canViewTask(au, task), name: task?.title, parentId: task?.workflowId });
      }
    }
  }

  @httpGet("/messages/:contentType/:contentId")
  public async forContent(
    @requestParam("contentType") contentType: string,
    @requestParam("contentId") contentId: string,
      req: express.Request,
      res: express.Response
  ): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!(await this.canReadContent(au, contentType, contentId))) return this.json([], 401);
      const churchId = au.churchId;
      const pageNumber = parseInt((req.query.page as string) || "1", 10);
      const pageSize = Math.min(Math.max(parseInt((req.query.limit as string) || "20", 10) || 20, 1), 100);

      // contentType matches case-insensitively in MySQL, so gate each row on its stored type as well.
      const conversations = await this.readableOnly(au, (await this.repos.conversation.loadForContent(
        churchId,
        contentType,
        contentId
      )) as Conversation[]);

      const messagesByConversation = await this.repos.message.loadForConversationsPaginated(
        churchId,
        conversations.map((c) => c.id),
        pageNumber,
        pageSize
      );
      for (const conversation of conversations) {
        conversation.messages = messagesByConversation.get(conversation.id) || [];
      }

      for (let i = conversations.length - 1; i >= 0; i--) {
        if (!conversations[i].messages || conversations[i].messages.length === 0) {
          conversations.splice(i, 1);
        }
      }

      await this.appendReactions(conversations, churchId, au.personId);

      return conversations;
    });
  }

  private async readableOnly(au: AuthenticatedUser, conversations: Conversation[]): Promise<Conversation[]> {
    const result: Conversation[] = [];
    for (const conv of conversations) if (await this.canReadConversation(au, conv)) result.push(conv);
    return result;
  }

  private async appendReactions(conversations: Conversation[], churchId: string, personId: string) {
    const messageIds: string[] = [];
    conversations.forEach((c) => (c.messages || []).forEach((m: Message) => { if (m?.id) messageIds.push(m.id); }));
    if (messageIds.length === 0) return;
    const rows = await this.repos.messageReaction.loadForMessages(churchId, messageIds);
    const byMessage = new Map<string, Map<string, ReactionSummary>>();
    for (const r of rows as MessageReaction[]) {
      let emojiMap = byMessage.get(r.messageId);
      if (!emojiMap) { emojiMap = new Map(); byMessage.set(r.messageId, emojiMap); }
      let entry = emojiMap.get(r.emoji);
      if (!entry) { entry = { emoji: r.emoji, count: 0, mine: false }; emojiMap.set(r.emoji, entry); }
      entry.count++;
      if (r.personId === personId) entry.mine = true;
    }
    conversations.forEach((c) => (c.messages || []).forEach((m) => {
      const emojiMap = byMessage.get(m.id);
      (m as Message & { reactions?: ReactionSummary[] }).reactions = emojiMap ? Array.from(emojiMap.values()) : [];
    }));
  }

  @httpGet("/:churchId/:contentType/:contentId")
  public async loadByContent(
    @requestParam("churchId") churchId: string,
    @requestParam("contentType") contentType: string,
    @requestParam("contentId") contentId: string,
      req: express.Request<{}, {}, null>,
      res: express.Response
  ): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      if (!(await this.canReadContent(this.authUser(), contentType, contentId))) return this.json([], 401);
      const data = await this.repos.conversation.loadForContent(churchId, contentType, contentId);
      const result = this.repos.conversation.convertAllToModel(data);
      if (!this.isSameChurch(this.authUser(), churchId) && result.some((conv) => !this.isAnonPublicConversation(conv))) return this.json([], 401);
      return this.readableOnly(this.authUser(), result);
    });
  }

  @httpGet("/:churchId/:id")
  public async loadById(@requestParam("churchId") churchId: string, @requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const data = await this.repos.conversation.loadById(churchId, id);
      if (!data) return this.json({}, 401);
      const result = this.repos.conversation.convertToModel(data);
      if (!(await this.canReadConversation(this.authUser(), result))) return this.json({}, 401);
      return result;
    });
  }

  // authz-exempt: self-service — every conversation's churchId is forced to au.churchId from the JWT before save
  @httpPost("/")
  public async save(req: express.Request<{}, {}, Conversation[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      // Signed-out callers have no church; without this they could create orphan conversations.
      if (!au?.churchId) return this.json({}, 401);
      for (const conversation of req.body) {
        if (conversation.id) {
          const existing = await this.repos.conversation.loadById(au.churchId, conversation.id);
          if (!existing) return this.json({}, 401);
          // A private thread belongs to its two people; giving it a group would put it in that group's feed.
          if (existing.contentType === "privateMessage") return this.json({}, 401);
          conversation.contentType = existing.contentType;
          conversation.contentId = existing.contentId;
          const isLeader = this.isGroupFeed(existing.contentType) && !!au.leaderGroupIds?.includes(existing.contentId);
          if (!this.isNote(existing.contentType) && !isLeader && !au.checkAccess(Permissions.content.edit)) return this.json({}, 401);
        }
        if (this.isMisspelledGatedType(conversation.contentType)) return this.json({}, 400);
        if (this.isNote(conversation.contentType) && !(await this.canUseNotes(au, conversation, "post"))) return this.json({}, 401);
        // A group feed row is seeded lazily by the first poster, so seeding needs the same rights as posting.
        if (this.isGroupFeed(conversation.contentType) && !(await this.canPostToGroupFeed(au, conversation.contentType, conversation.contentId))) return this.json({}, 401);
        if (this.isEventRequest(conversation.contentType) && !(await this.canUseEventRequest(au, conversation.contentId))) return this.json({}, 401);
        if (!conversation.id && !(await this.canStart(au, conversation))) return this.json({}, 401);
      }
      const promises: Promise<Conversation>[] = [];
      req.body.forEach((conversation) => {
        conversation.churchId = au.churchId;
        promises.push(this.isEventRequest(conversation.contentType) && !conversation.id ? this.saveEventRequestThread(conversation) : this.repos.conversation.save(conversation));
      });
      const result = await Promise.all(promises);
      // Notify subscribed clients so other tabs see the new conversation.
      const activityPromises: Promise<unknown>[] = [];
      result.forEach((c) => {
        const room = contentRoom(c.contentType, c.contentId);
        if (!room) return;
        activityPromises.push(DeliveryHelper.sendConversationMessages({
          churchId: c.churchId,
          conversationId: room,
          action: "conversationActivity",
          data: { contentType: c.contentType, contentId: c.contentId, conversationId: c.id, kind: "created" }
        }));
      });
      await Promise.all(activityPromises);
      return this.repos.conversation.convertAllToModel(result);
    });
  }

  // Types with a read rule of their own can only be opened by people who pass it, and a thread only
  // shows in the feed of a group its starter belongs to. Notes, group feeds and requests are gated above.
  private async canStart(au: AuthenticatedUser, conversation: { contentType?: string; contentId?: string; groupId?: string }): Promise<boolean> {
    const { contentType, contentId, groupId } = conversation;
    if (this.isNote(contentType) || this.isGroupFeed(contentType) || this.isEventRequest(contentType)) return true;
    if (["task", "workflowCard", "streamingLiveHost"].includes(contentType) && !(await this.canReadContent(au, contentType, contentId))) return false;
    return !groupId || !!au.groupIds?.includes(groupId) || !!au.checkAccess(Permissions.content.edit);
  }

  // A request has one thread. Staff and the requester can both open an empty one and post first, so
  // the second to save gets the thread the first one made.
  private async saveEventRequestThread(conversation: Conversation): Promise<Conversation> {
    const existing = await this.repos.conversation.loadForContent(conversation.churchId, "eventRequest", conversation.contentId);
    if (existing.length > 0) return existing[0];
    return this.repos.conversation.save({ ...conversation, visibility: "hidden", allowAnonymousPosts: false, groupId: undefined });
  }

  // loadPosts returns every conversation tied to the groups, including private threads, leader-only and event notes;
  // only callers who pass the notes gate may see those.
  private async withoutHiddenNotes(au: AuthenticatedUser, conversations: Conversation[]): Promise<Conversation[]> {
    if (!Array.isArray(conversations)) return [];
    const visible: Conversation[] = [];
    for (const c of conversations) {
      if (c.contentType === "privateMessage") continue;
      if (!this.isNote(c.contentType) || await this.canUseNotes(au, c, "view")) visible.push(c);
    }
    return visible;
  }

  @httpGet("/posts/group/:groupId")
  public async getPostsForGroup(@requestParam("groupId") groupId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!(await this.canReadContent(au, "group", groupId))) return this.json([], 401);
      const result = await this.withoutHiddenNotes(au, await this.repos.conversation.loadPosts(au.churchId, [groupId]));
      await this.appendMessages(result, au.churchId);
      return result;
    });
  }

  @httpGet("/posts")
  public async getPosts(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const result = await this.withoutHiddenNotes(au, await this.repos.conversation.loadPosts(au.churchId, au.groupIds || []));
      await this.appendMessages(result, au.churchId);
      return result;
    });
  }

  @httpPost("/start")
  public async start(req: express.Request<{}, {}, { groupId: string; contentType: string; contentId: string; title: string; comment: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.isAuthenticated(au)) return this.json({}, 401);
      if (this.isMisspelledGatedType(req.body?.contentType)) return this.json({}, 400);
      if (this.isNote(req.body.contentType) && !(await this.canUseNotes(au, req.body, "post"))) return this.json({}, 401);
      if (this.isGroupFeed(req.body.contentType) && !(await this.canPostToGroupFeed(au, req.body.contentType, req.body.contentId))) return this.json({}, 401);
      if (this.isEventRequest(req.body.contentType) && !(await this.canUseEventRequest(au, req.body.contentId))) return this.json({}, 401);
      if (!(await this.canStart(au, req.body))) return this.json({}, 401);
      const c: Conversation = {
        churchId: au.churchId,
        contentType: req.body.contentType,
        contentId: req.body.contentId,
        title: req.body.title,
        dateCreated: new Date(),
        visibility: "public",
        allowAnonymousPosts: false,
        groupId: req.body.groupId
      };
      const conversation = await this.repos.conversation.save(c);

      const m: Message = {
        churchId: au.churchId,
        conversationId: conversation.id,
        personId: au.personId,
        displayName: au.firstName + " " + au.lastName,
        timeSent: new Date(),
        content: req.body.comment,
        messageType: "comment"
      };
      await this.repos.message.save(m);

      await this.repos.conversation.updateStats(au.churchId, conversation.id);

      return conversation;
    });
  }

  // authz-exempt: self-service — any member may ensure their own church's public livestream room, and
  // the room is created under au.churchId. actionWrapper does NOT reject anonymous callers (it passes
  // the action an empty AuthenticatedUser), so isAuthenticated is what makes "from the JWT" true here;
  // without it an anonymous POST created rooms under churchId "".
  @httpPost("/ensure")
  public async ensure(req: express.Request<{}, {}, { contentType?: string; contentId?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.isAuthenticated(au)) return this.json({}, 401);
      if (req.body?.contentType !== "streamingLive" || !req.body?.contentId) return this.json({}, 401);
      return await this.getOrCreate(au.churchId, "streamingLive", req.body.contentId, "public", true, false);
    });
  }

  @httpGet("/current/:churchId/:contentType/:contentId")
  public async current(
    @requestParam("churchId") churchId: string,
    @requestParam("contentType") contentType: string,
    @requestParam("contentId") contentId: string,
      req: express.Request<{}, {}, {}>,
      res: express.Response
  ): Promise<unknown> {
    if (contentType !== "streamingLive") {
      return this.actionWrapper(req, res, async (au) => {
        if (!this.isSameChurch(au, churchId)) return this.json({}, 401);
        if (this.isMisspelledGatedType(contentType)) return this.json({}, 400);
        // A person id cannot show who takes part in a private thread; participants open it by conversation id.
        if (contentType === "privateMessage") return this.json({}, 401);
        if (!(await this.canReadContent(au, contentType, contentId))) return this.json({}, 401);
        const conversation = await this.getOrCreate(churchId, contentType, contentId, "public", false, contentType === "streamingLiveHost");
        if (contentType === "streamingLiveHost" && conversation?.contentId) await this.getOrCreate(churchId, "streamingLive", conversation.contentId, "public", true, false);
        return conversation;
      });
    }
    return this.actionWrapperAnon(req, res, async () => {
      const au = this.authUser();
      if (this.isSameChurch(au, churchId)) return await this.getOrCreate(churchId, contentType, contentId, "public", true, false);
      const existing = await this.repos.conversation.loadCurrent(churchId, contentType, contentId);
      if (existing) {
        const conv = this.repos.conversation.convertToModel(existing);
        if (!this.isAnonPublicConversation(conv)) return this.json({}, 401);
        return conv;
      }
      // Anonymous viewers may lazily create the public livestream room, but only for a real church
      // (the /ensure hole this guards against was rooms created under garbage churchIds).
      // Lazy import: the gateway chain pulls in DB/env modules the unit-test harness doesn't stub.
      const { getMembershipModuleGateway } = await import("../../../shared/modules/MembershipModuleGateway.js");
      const church = await getMembershipModuleGateway().loadChurch(churchId);
      if (!church) return this.json({}, 404);
      return await this.getOrCreate(churchId, contentType, contentId, "public", true, false);
    });
  }


  @httpDelete("/:churchId/:id")
  public async delete(@requestParam("churchId") _churchId: string, @requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit)) return this.json({}, 401);
      if ((await this.repos.conversation.loadById(au.churchId, id))?.contentType === "privateMessage") return this.json({}, 401);
      const { getContentModuleGateway } = await import("../../../shared/modules/ContentModuleGateway.js");
      await getContentModuleGateway().deleteChatFiles(au.churchId, id);
      await this.repos.conversation.delete(au.churchId, id);
      return this.json({});
    });
  }

  private async getOrCreate(churchId: string, contentType: string, contentId: string, visibility: string, allowAnonymousPosts: boolean, decryptContentId: boolean) {
    const CONTENT_ID = decryptContentId && contentId.length > 11 ? EncryptionHelper.decrypt(contentId.toString()) : contentId;
    let result: Conversation = await this.repos.conversation.loadCurrent(churchId, contentType, CONTENT_ID);
    if (result === null) {
      result = {
        contentId: CONTENT_ID,
        contentType,
        dateCreated: new Date(),
        title: contentType + " #" + CONTENT_ID,
        churchId,
        visibility,
        allowAnonymousPosts
      };
      result = await this.repos.conversation.save(result);
    }
    return result;
  }
}
