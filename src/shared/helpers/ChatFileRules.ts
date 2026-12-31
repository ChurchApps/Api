import { FormFileRules } from "./FormFileRules.js";

// One PDF, JPG or PNG attached to a chat message, kept in the church's connected storage. Types, size and first-bytes
// checks are the form file rules. The message text carries a link to /mobile/attachment/{fileId}.
export const CHAT_FILE_CONTENT_TYPE = "chatMessage";
export const CHAT_FILE_CONVERSATION_TYPES = ["group", "groupAnnouncement", "privateMessage"];

const ATTACHMENT_PATH = "/mobile/attachment/([A-Za-z0-9_-]{1,64})";

export class ChatFileRules {
  // The uploader is part of the key because the files table has no person column and deletes need to know it.
  static buildKey(churchId: string, conversationId: string, personId: string, token: string, fileName: string): string | null {
    return FormFileRules.buildKeyFor(CHAT_FILE_CONTENT_TYPE, churchId, conversationId, personId, token, fileName);
  }

  static uploaderOf(key: string | undefined): string | null {
    return FormFileRules.ownerOf(CHAT_FILE_CONTENT_TYPE, key);
  }

  static attachmentIds(content: string | null | undefined): string[] {
    return [...(content || "").matchAll(new RegExp(ATTACHMENT_PATH, "g"))].map((m) => m[1]);
  }

  // Message text for a notification, with each attachment link shown as its file name.
  static previewText(content: string | null | undefined): string {
    return (content || "").replace(new RegExp(`\\[([^\\]]*)\\]\\([^\\s)]*${ATTACHMENT_PATH}\\)`, "g"), "$1");
  }
}
