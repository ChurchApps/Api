import crypto from "crypto";
import path from "path";

// "File Upload" form questions: the rules both membership (which takes the upload) and content (which stores it) apply.
// One PDF, JPG or PNG per question, up to 10 MB, kept under
// /{churchId}/files/formSubmission/{formId}/{questionId}/{token}/{fileName} in the church's connected storage.
export const FORM_FILE_QUESTION_TYPE = "File Upload";
export const FORM_FILE_CONTENT_TYPE = "formSubmission";
export const FORM_FILE_MAX_BYTES = 10485760;

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const UPLOAD_TOKEN = /^[a-f0-9]{32}$/;
// The key doubles as files.externalId (varchar 255) for Dropbox and OneDrive, so long names are shortened.
const MAX_NAME_LENGTH = 120;
const ALLOWED: Record<string, string[]> = {
  "application/pdf": [".pdf"],
  "image/jpeg": [".jpg", ".jpeg"],
  "image/png": [".png"]
};
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a
]);

export class FormFileRules {
  static newToken(): string {
    return crypto.randomBytes(16).toString("hex");
  }

  static safeFileName(fileName: string): string {
    const name = path.basename(fileName || "").replace(/\.\.+/g, ".");
    if (name.length <= MAX_NAME_LENGTH) return name;
    const ext = path.extname(name).slice(0, 10);
    return name.slice(0, MAX_NAME_LENGTH - ext.length) + ext;
  }

  static buildKey(churchId: string, formId: string, questionId: string, token: string, fileName: string): string | null {
    return this.buildKeyFor(FORM_FILE_CONTENT_TYPE, churchId, formId, questionId, token, fileName);
  }

  static buildKeyFor(contentType: string, churchId: string, contentId: string, ownerId: string, token: string, fileName: string): string | null {
    if (![churchId, contentId, ownerId].every((id) => SAFE_ID.test(id || "")) || !UPLOAD_TOKEN.test(token || "")) return null;
    const name = this.safeFileName(fileName);
    if (!name || name === ".") return null;
    return "/" + churchId + "/files/" + contentType + "/" + contentId + "/" + ownerId + "/" + token + "/" + name;
  }

  // contentPath holds the key, whose segment after the form id is the question id.
  static questionIdOf(key: string | undefined): string | null {
    return this.ownerOf(FORM_FILE_CONTENT_TYPE, key);
  }

  // The id after the content id: the question of a form file, the uploader of a chat file (ChatFileRules).
  static ownerOf(contentType: string, key: string | undefined): string | null {
    const parts = (key || "").split("/");
    const i = parts.indexOf(contentType);
    return i >= 0 && parts.length > i + 2 ? parts[i + 2] : null;
  }

  static mimeTypeFor(fileName: string): string | null {
    const ext = path.extname(fileName || "").toLowerCase();
    return Object.keys(ALLOWED).find((mime) => ALLOWED[mime].includes(ext)) || null;
  }

  // Extension and declared mime type must agree, and the size must be within the limit.
  static checkType(fileName: string, mimeType: string, size: number): "unsupported_file_type" | "file_too_large" | null {
    const expected = this.mimeTypeFor(fileName);
    if (!expected || expected !== (mimeType || "").toLowerCase()) return "unsupported_file_type";
    if (!(size > 0) || size > FORM_FILE_MAX_BYTES) return "file_too_large";
    return null;
  }

  // The first bytes must be what the extension claims: %PDF-, a JPEG SOI marker, or the PNG signature.
  static checkMagic(buffer: Buffer, fileName: string): boolean {
    if (!buffer) return false;
    switch (this.mimeTypeFor(fileName)) {
      case "application/pdf": return buffer.subarray(0, 5).toString("latin1") === "%PDF-";
      case "image/jpeg": return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
      case "image/png": return buffer.subarray(0, 8).equals(PNG_SIGNATURE);
      default: return false;
    }
  }
}
