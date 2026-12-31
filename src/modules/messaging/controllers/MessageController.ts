import { controller, httpGet, httpPost, httpDelete, requestParam } from "inversify-express-utils";
import express from "express";
import { AuthenticatedUser } from "@churchapps/apihelper";
import { MessagingBaseController } from "./MessagingBaseController.js";
import { Conversation, Message } from "../models/index.js";
import { DeliveryHelper } from "../helpers/DeliveryHelper.js";
import { NotificationHelper } from "../helpers/NotificationHelper.js";
import { MessagePostTimer } from "../helpers/MessagePostTimer.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";
import { FormFileRules } from "../../../shared/helpers/FormFileRules.js";
import { ChatFileRules, CHAT_FILE_CONVERSATION_TYPES } from "../../../shared/helpers/ChatFileRules.js";

const contentRoom = (contentType?: string, contentId?: string) =>
  contentType && contentId ? `content-${contentType}-${contentId}` : null;

interface MemberPost {
  req: express.Request;
  user: AuthenticatedUser;
  previous?: Message;
}

interface AttachmentUploadBody { conversationId: string; fileName: string; mimeType: string; size: number }
interface AttachmentBody { conversationId: string; uploadToken: string; fileName: string }

@controller("/messaging/messages")
export class MessageController extends MessagingBaseController {
  @httpGet("/conversation/:conversationId")
  public async loadByConversation(@requestParam("conversationId") conversationId: string, req: express.Request<{}, {}, []>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const conv = this.repos.conversation.convertToModel(await this.repos.conversation.loadById(au.churchId, conversationId));
      if (!(await this.canReadConversation(au, conv))) return this.json([], 401);
      const messages: Message[] = await this.repos.message.loadForConversation(au.churchId, conversationId);
      return this.repos.message.convertAllToModel(messages);
    });
  }

  @httpGet("/catchup/:churchId/:conversationId")
  public async catchup(@requestParam("churchId") churchId: string, @requestParam("conversationId") conversationId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const data = await this.repos.conversation.loadById(churchId, conversationId);
      if (!data) return this.json([], 401);
      const conv = this.repos.conversation.convertToModel(data);
      if (!(await this.canReadConversation(this.authUser(), conv))) return this.json([], 401);
      const messages: Message[] = await this.repos.message.loadForConversation(churchId, conversationId);
      return this.repos.message.convertAllToModel(messages);
    });
  }

  @httpPost("/send")
  public async send(req: express.Request<{}, {}, Message[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const timer = new MessagePostTimer("/messaging/messages/send");
      try {
        timer.count("messages", req.body?.length);
        for (const message of req.body) {
          const convData = await timer.timed("conv", () => this.repos.conversation.loadById(message.churchId, message.conversationId));
          const conv = convData ? this.repos.conversation.convertToModel(convData) : null;
          if (!conv?.id || conv.allowAnonymousPosts !== true || !this.isAnonPublicConversation(conv) || this.isNote(conv.contentType)) return this.json({ error: "Anonymous posting not allowed" }, 401);
          message.id = undefined;
          message.personId = null;
          message.churchId = conv.churchId;
        }
        const result = await Promise.all(req.body.map(message => this.saveAndDeliver(message, timer)));
        return this.repos.message.convertAllToModel(result);
      } finally {
        timer.finish();
      }
    });
  }

  @httpPost("/setCallout")
  public async setCallout(req: express.Request<{}, {}, Message>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit)) return this.json({}, 401);
      const message = req.body;
      message.churchId = au.churchId;

      // Send real-time callout update
      await DeliveryHelper.sendConversationMessages({
        churchId: message.churchId,
        conversationId: message.conversationId,
        action: "callout",
        data: message
      });

      return message;
    });
  }

  @httpGet("/:churchId/:id")
  public async loadById(@requestParam("churchId") churchId: string, @requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const data = await this.repos.message.loadById(churchId, id);
      if (!data) return this.json({}, 401);
      const message = this.repos.message.convertToModel(data);
      if (!message?.conversationId) return this.json({}, 401);
      const convData = await this.repos.conversation.loadById(churchId, message.conversationId);
      if (!convData) return this.json({}, 401);
      const conv = this.repos.conversation.convertToModel(convData);
      if (!(await this.canReadConversation(this.authUser(), conv))) return this.json({}, 401);
      return message;
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, Message[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const timer = new MessagePostTimer("/messaging/messages");
      try {
        timer.count("messages", req.body?.length);
        const previous = new Map<string, Message>();
        for (const message of req.body) {
          const existing = message.id ? await this.repos.message.loadById(au.churchId, message.id) : null;
          // An edit stays in the conversation the message is in, so the checks below run against the right one.
          if (existing?.conversationId) message.conversationId = existing.conversationId;
          const conv = this.repos.conversation.convertToModel(await timer.timed("conv", () => this.repos.conversation.loadById(au.churchId, message.conversationId)));
          if (this.isNote(conv?.contentType) && !(await this.canUseNotes(au, conv, "post"))) return this.json({}, 401);
          // New posts need posting rights; an edit's author already participated, so it keeps the author-or-staff rule below.
          if (!message.id && (!conv?.id || !(await timer.timed("canPost", () => this.canPost(au, conv))))) return this.json({}, 401);
          if (message.id) {
            // Editing is author-or-staff only - leaders get delete, not rewrite - and authorship is never reassignable.
            if (!existing?.id) return this.json({ error: "Message not found" }, 404);
            const isOwner = !!existing?.personId && existing.personId === au.personId;
            if (!isOwner && (conv?.contentType === "privateMessage" || !au.checkAccess(Permissions.content.edit))) return this.json({}, 401);
            message.personId = existing.personId ?? null;
            message.displayName = existing.displayName;
            previous.set(message.id, existing);
          }
        }
        const result = await Promise.all(req.body.map(message => {
          message.churchId = au.churchId;
          // Readers see the author by personId, so a new message is always the caller's own.
          if (!message.id) message.personId = au.personId || null;
          if (!message.id) message.displayName = [au.firstName, au.lastName].filter(Boolean).join(" ") || message.displayName;
          return this.saveAndDeliver(message, timer, { req, user: au, previous: previous.get(message.id) });
        }));
        for (const message of result) {
          const before = previous.get(message.id);
          if (!before || typeof message.content !== "string") continue;
          const kept = ChatFileRules.attachmentIds(message.content);
          await this.removeAttachments(before, ChatFileRules.attachmentIds(before.content).filter((id) => !kept.includes(id)));
        }
        return this.repos.message.convertAllToModel(result);
      } finally {
        timer.finish();
      }
    });
  }

  // A chat attachment uploads straight from the browser to the church's own connected storage. The member asks for an
  // upload link here, uploads, then registers the file with POST /attachments and links to it in the message text.
  @httpPost("/attachments/uploadUrl")
  public async attachmentUploadUrl(req: express.Request<{}, {}, AttachmentUploadBody>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { conversationId, fileName: rawName, mimeType, size } = req.body || ({} as AttachmentUploadBody);
      if (!(await this.canAttach(au, conversationId))) return this.json({}, 401);
      const fileName = FormFileRules.safeFileName(rawName);
      const typeError = FormFileRules.checkType(fileName, mimeType, Number(size));
      if (typeError) return this.json({ error: typeError }, 400);
      const gateway = await this.contentGateway();
      if (!(await gateway.consumeChatUploadRate(au.personId))) return this.json({ error: "Too many uploads. Please try again later." }, 429);
      const uploadToken = FormFileRules.newToken();
      const key = ChatFileRules.buildKey(au.churchId, conversationId, au.personId, uploadToken, fileName);
      if (!key) return this.json({ error: "invalid_file" }, 400);
      try {
        const upload = await gateway.getChatUploadUrl(au.churchId, key, mimeType.toLowerCase(), Number(size), req.headers?.origin);
        if (!upload) return this.json({ error: "storage_not_connected" }, 400);
        return { upload, uploadToken, fileName };
      } catch (e) {
        console.error("Chat upload link failed:", e);
        return this.json({ error: "storage_provider_error" }, 400);
      }
    });
  }

  @httpPost("/attachments")
  public async attach(req: express.Request<{}, {}, AttachmentBody>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { conversationId, uploadToken, fileName: rawName } = req.body || ({} as AttachmentBody);
      if (!(await this.canAttach(au, conversationId))) return this.json({}, 401);
      const fileName = FormFileRules.safeFileName(rawName);
      const key = ChatFileRules.buildKey(au.churchId, conversationId, au.personId, uploadToken, fileName);
      if (!key) return this.json({ error: "invalid_file" }, 400);
      const gateway = await this.contentGateway();
      try {
        const verified = await gateway.verifyChatUpload(au.churchId, key, fileName);
        if ("error" in verified) return this.json({ error: verified.error }, 400);
        const file = await gateway.saveChatFile(au.churchId, conversationId, key, fileName, verified);
        return { id: file.id, fileName: file.fileName, fileType: file.fileType, size: file.size };
      } catch (e) {
        console.error("Chat upload check failed:", e);
        return this.json({ error: "storage_provider_error" }, 400);
      }
    });
  }

  // Only people who can read the conversation get a link to its files.
  @httpGet("/attachments/:fileId/link")
  public async attachmentLink(@requestParam("fileId") fileId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.isAuthenticated(au) || !au.personId) return this.json({}, 401);
      const gateway = await this.contentGateway();
      const file = await gateway.loadChatFile(au.churchId, fileId);
      if (!file) return this.json({}, 404);
      const conv = this.repos.conversation.convertToModel(await this.repos.conversation.loadById(au.churchId, file.contentId));
      if (!(await this.canReadConversation(au, conv))) return this.json({}, 401);
      try {
        const url = await gateway.getChatFileUrl(file);
        return url ? { url, fileName: file.fileName, fileType: file.fileType } : this.json({}, 404);
      } catch (e) {
        console.error("Chat file link failed:", e);
        return this.json({}, 404);
      }
    });
  }

  private async canAttach(au: AuthenticatedUser, conversationId: string): Promise<boolean> {
    if (!this.isAuthenticated(au) || !au.personId || typeof conversationId !== "string" || !conversationId) return false;
    const conv = this.repos.conversation.convertToModel(await this.repos.conversation.loadById(au.churchId, conversationId));
    return CHAT_FILE_CONVERSATION_TYPES.includes(conv?.contentType) && this.canPost(au, conv);
  }

  // Removes only files the message's author uploaded, so naming someone else's file in your own message cannot delete it.
  private async removeAttachments(message: Message, fileIds: string[]) {
    if (fileIds.length === 0 || !message.personId) return;
    await (await this.contentGateway()).deleteChatFiles(message.churchId, message.conversationId, fileIds, message.personId);
  }

  // Lazy import, as in MessagingBaseController.
  private async contentGateway() {
    const { getContentModuleGateway } = await import("../../../shared/modules/ContentModuleGateway.js");
    return getContentModuleGateway();
  }

  private async saveAndDeliver(message: Message, timer: MessagePostTimer, member?: MemberPost): Promise<Message> {
    const shouldNotify = !member || (!message.id && message.messageType !== "subscription");
    const saved = await timer.timed("save", () => this.repos.message.save(message));
    const logFields = { route: timer.route, churchId: saved.churchId, conversationId: saved.conversationId, messageId: saved.id };
    console.debug("[chat-push] message saved", {
      ...logFields,
      senderPersonId: saved.personId || null,
      ...(member && { authPersonId: member.user.personId || null }),
      messageType: saved.messageType || "comment"
    });
    if (!member && !saved.personId) console.debug("[chat-push] anonymous send route saved message without personId", logFields);

    const { churchId, conversationId } = message;
    const [conversation] = await Promise.all([
      timer.timed("load", () => this.repos.conversation.loadById(churchId, conversationId)),
      timer.timed("stats", () => this.repos.conversation.updateStats(churchId, conversationId))
    ]);
    const conv = this.repos.conversation.convertToModel(conversation);
    timer.count("posts", conv?.postCount);

    const room = contentRoom(conv?.contentType, conv?.contentId);
    const existing = member?.previous;
    await Promise.all([
      timer.timed("delivery", () => DeliveryHelper.sendConversationMessages({ churchId, conversationId, action: "message", data: saved }))
        .then(n => timer.count("connections", n)),
      room && timer.timed("room", () => DeliveryHelper.sendConversationMessages({
        churchId,
        conversationId: room,
        action: "conversationActivity",
        data: { contentType: conv.contentType, contentId: conv.contentId, conversationId: conv.id, kind: "message" }
      })).then(n => timer.count("roomConnections", n)),
      shouldNotify && timer.timed("notify", () => NotificationHelper.checkShouldNotify(conv, saved, saved.personId || "anonymous")),
      member && timer.timed("audit", () => this.logNoteAudit(member.req, member.user, conv, existing ? "note_updated" : "note_saved", {
        op: existing ? "update" : "create",
        before: existing ? { content: existing.content, displayName: existing.displayName, timeSent: existing.timeSent } : null,
        after: { content: saved.content, displayName: saved.displayName },
        messageId: saved.id,
        conversationId: saved.conversationId,
        contentType: conv?.contentType,
        contentId: conv?.contentId
      }))
    ]);
    return saved;
  }

  // Toggle an emoji reaction on a message (delete the caller's existing one, else add).
  @httpPost("/:messageId/reactions")
  public async toggleReaction(@requestParam("messageId") messageId: string, req: express.Request<{}, {}, { emoji: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const emoji = (req.body?.emoji || "").toString();
      if (!emoji) return this.json({ error: "emoji is required" }, 400);
      const message = await this.repos.message.loadById(au.churchId, messageId);
      if (!message || Object.keys(message).length === 0) return this.json({ error: "Message not found" }, 404);
      const conv = this.repos.conversation.convertToModel(await this.repos.conversation.loadById(au.churchId, message.conversationId));
      if (!conv?.id) return this.json({ error: "Conversation not found" }, 404);

      const allowed = await this.canParticipate(au, conv);
      if (!allowed) return this.json({}, 401);

      const existing = await this.repos.messageReaction.loadOne(au.churchId, messageId, au.personId, emoji);
      let added: boolean;
      if (existing) {
        await this.repos.messageReaction.delete(au.churchId, existing.id);
        added = false;
      } else {
        await this.repos.messageReaction.create({ churchId: au.churchId, messageId, conversationId: message.conversationId, personId: au.personId, emoji });
        added = true;
      }

      await DeliveryHelper.sendConversationMessages({
        churchId: au.churchId,
        conversationId: message.conversationId,
        action: "reaction",
        data: { messageId, conversationId: message.conversationId, personId: au.personId, emoji, added }
      });

      return { messageId, emoji, added };
    });
  }

  // Creating a message. Group feeds are stricter than participating (leader-only announcements and the
  // group's per-feed toggles); everything else is the participation rule. Reactions stay on
  // canParticipate so members can still react in a feed they cannot post to.
  private async canPost(au: AuthenticatedUser, conv: Conversation): Promise<boolean> {
    if (this.isGroupFeed(conv.contentType)) return this.canPostToGroupFeed(au, conv.contentType, conv.contentId);
    return this.canParticipate(au, conv);
  }

  // Group / announcement conversations gate on group membership; DMs on being a
  // participant; staff with content.edit may always act (moderation).
  private async canParticipate(au: AuthenticatedUser, conv: Conversation): Promise<boolean> {
    if (this.isNote(conv.contentType)) return this.canUseNotes(au, conv, "post");
    if (this.isEventRequest(conv.contentType)) return this.canUseEventRequest(au, conv.contentId);
    if (conv.contentType === "privateMessage") return this.isPrivateMessageParticipant(au, conv);
    if (au.checkAccess(Permissions.content.edit)) return true;
    if (conv.contentType === "group" || conv.contentType === "groupAnnouncement") {
      return !!conv.contentId && au.groupIds?.includes(conv.contentId);
    }
    if (conv.contentType === "streamingLive") return this.isAnonPublicConversation(conv);
    if (conv.contentType === "streamingLiveHost") return !!au.checkAccess(Permissions.chat.host);
    if (conv.contentType === "workflowCard" || conv.contentType === "task") return this.canUseWorkflowCard(au, conv.contentId);
    return false;
  }

  // Staff with content.edit moderate anywhere; group leaders moderate their own group's
  // conversations. Person notes are never leader-moderated - they run through the notes RBAC.
  private async canModerate(au: AuthenticatedUser, conv: Conversation): Promise<boolean> {
    if (this.isNote(conv?.contentType)) return this.canUseNotes(au, conv, "post");
    // The requester removes only their own messages; calendar staff may remove any in the thread.
    if (this.isEventRequest(conv?.contentType)) return this.isCalendarStaff(au);
    if (conv?.contentType === "privateMessage") return false;
    if (au.checkAccess(Permissions.content.edit)) return true;
    if (conv?.contentType === "group" || conv?.contentType === "groupAnnouncement") {
      return !!conv.contentId && !!au.leaderGroupIds?.includes(conv.contentId);
    }
    return false;
  }

  // Notes share this route with chat, which the universal audit opts out of, so note edits and deletes
  // are logged here explicitly. Chat is never logged.
  private async logNoteAudit(req: express.Request, au: AuthenticatedUser, conv: Conversation, action: string, details: object) {
    if (!this.isNote(conv?.contentType)) return;
    const category = this.isPersonNote(conv.contentType) ? "person" : conv.contentType === "groupNote" ? "group" : "settings";
    await this.writeAuditLog(req, au, category, action, "note", conv.contentId, details);
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const message = await this.repos.message.loadById(au.churchId, id);
      if (Object.keys(message).length === 0) {
        return this.json({ error: "Message not found" }, 404);
      }
      const conv = this.repos.conversation.convertToModel(await this.repos.conversation.loadById(au.churchId, message.conversationId));
      const isOwner = !!message.personId && message.personId === au.personId;
      if (!isOwner && !(await this.canModerate(au, conv))) {
        return this.json({ error: "Unauthorized" }, 401);
      }
      await this.logNoteAudit(req, au, conv, "note_deleted", {
        op: "delete",
        before: { content: message.content, displayName: message.displayName, personId: message.personId, timeSent: message.timeSent },
        after: null,
        messageId: id,
        conversationId: message.conversationId,
        contentType: conv?.contentType,
        contentId: conv?.contentId
      });
      await this.repos.message.delete(au.churchId, id);
      await this.repos.conversation.updateStats(au.churchId, message.conversationId);

      // Send real-time delete notification
      (await DeliveryHelper.sendConversationMessages({
        churchId: au.churchId,
        conversationId: message.conversationId,
        action: "deleteMessage",
        data: { id }
      }));
      await this.removeAttachments(message, ChatFileRules.attachmentIds(message.content));

      return this.json({ message: "Message deleted successfully" }, 200);
    });
  }
}
