import axios, { AxiosError } from "axios";
import crypto from "crypto";
import path from "path";
import type { IStorageProvider, PresignedPostData } from "@churchapps/apihelper";
import { StorageProvider } from "../models/index.js";
import type { StorageProviderRepo } from "../repositories/StorageProviderRepo.js";
import { ByosAuth } from "./ByosAuth.js";
import type { UploadUrlOptions } from "./FormFileStorage.js";

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
// appProperties key holding the B1 storage key, for files looked up by key rather than by stored file id
const KEY_PROPERTY = "b1Key";
// Drive allows 124 bytes of UTF-8 per property, name and value together, and answers a longer one with a 403. With a
// resumable session that 403 appears to reach the browser sending the file, not the call that opens the session.
const MAX_PROPERTY_BYTES = 124;

// Short keys are stored as they are (sync zips already in churches' Drives are tagged that way), longer ones as a hash.
const keyTag = (key: string) => (Buffer.byteLength(KEY_PROPERTY + key, "utf8") <= MAX_PROPERTY_BYTES ? key : crypto.createHash("sha256").update(key).digest("hex"));

// drive.file scope: only files/folders created by the app are visible, which is all we need.
// Files are identified by Drive file id (stored in files.externalId), not by path.
export class GoogleDriveStorageProvider implements IStorageProvider {
  public readonly name = "googledrive";

  constructor(private row: StorageProvider, private repo: StorageProviderRepo) {}

  private async token(): Promise<string> {
    const token = await ByosAuth.getAccessToken(this.repo, this.row);
    if (!token) throw new Error("Google Drive is not connected");
    return token;
  }

  private headers(token: string) {
    return { Authorization: "Bearer " + token };
  }

  // The browser PUTs the file straight to the session url. Google ties a session's CORS headers to the Origin that opened
  // it, so the browser's origin is passed along; without it the browser may be refused.
  private uploadSessionHeaders(token: string, contentType: string, size: number, origin?: string): Record<string, string> {
    const headers: Record<string, string> = { ...this.headers(token), "X-Upload-Content-Type": contentType, "X-Upload-Content-Length": String(size) };
    if (origin && /^https?:\/\//i.test(origin)) headers.Origin = origin;
    return headers;
  }

  private async ensureFolder(token: string): Promise<string> {
    const settings = JSON.parse(this.row.settings || "{}");
    if (settings.folderId) return settings.folderId;
    const resp = await axios.post(API + "/files", { name: "B1 Files", mimeType: "application/vnd.google-apps.folder" }, { headers: this.headers(token) });
    settings.folderId = resp.data.id;
    this.row.settings = JSON.stringify(settings);
    await this.repo.save(this.row);
    return settings.folderId;
  }

  private async makePublic(token: string, fileId: string): Promise<void> {
    await axios.post(API + "/files/" + fileId + "/permissions", { role: "reader", type: "anyone" }, { headers: this.headers(token) });
  }

  public async store(key: string, contentType: string, contents: Buffer): Promise<string> {
    const token = await this.token();
    const folderId = await this.ensureFolder(token);
    const boundary = "b1_" + Date.now().toString(36);
    const metadata = JSON.stringify({ name: path.basename(key), parents: [folderId] });
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`),
      contents,
      Buffer.from(`\r\n--${boundary}--`)
    ]);
    const headers = { ...this.headers(token), "Content-Type": `multipart/related; boundary=${boundary}` };
    const resp = await axios.post(UPLOAD_API + "/files?uploadType=multipart", body, { headers, maxBodyLength: 60000000 });
    await this.makePublic(token, resp.data.id);
    return resp.data.id;
  }

  public async getUploadUrl(key: string, contentType: string, size: number, options?: UploadUrlOptions): Promise<PresignedPostData | null> {
    const token = await this.token();
    const folderId = await this.ensureFolder(token);
    const headers = this.uploadSessionHeaders(token, contentType, size, options?.origin);
    const resp = await axios.post(UPLOAD_API + "/files?uploadType=resumable", { name: path.basename(key), parents: [folderId] }, { headers });
    const url = resp.headers.location || resp.headers.Location;
    if (!url) return null;
    return { url, fields: {}, key, method: "PUT", rawBody: true, externalIdField: "id" };
  }

  // Drive ids files, not paths, so a plain create duplicates on every upload. For files that must keep a
  // stable identity (FreeShow sync zips), tag them with the full key and PATCH the existing file instead.
  public async getReplaceUploadUrl(key: string, contentType: string, size: number, options?: UploadUrlOptions): Promise<PresignedPostData | null> {
    const token = await this.token();
    const headers = this.uploadSessionHeaders(token, contentType, size, options?.origin);
    const existing = await this.findByKey(token, key);
    const resp = existing
      ? await axios.patch(UPLOAD_API + "/files/" + existing.id + "?uploadType=resumable", {}, { headers })
      : await axios.post(UPLOAD_API + "/files?uploadType=resumable", { name: path.basename(key), parents: [await this.ensureFolder(token)], appProperties: { [KEY_PROPERTY]: keyTag(key) } }, { headers });
    const url = resp.headers.location || resp.headers.Location;
    if (!url) return null;
    return { url, fields: {}, key, method: "PUT", rawBody: true, externalIdField: "id" };
  }

  // Location and change markers for a file written by getReplaceUploadUrl. Its client never registers a
  // files row, so confirmUpload never runs; the file is shared publicly here the first time it is read.
  public async getKeyedFileInfo(key: string): Promise<{ url: string; md5: string | null; modified: string | null; size: number | null } | null> {
    const token = await this.token();
    const file = await this.findByKey(token, key);
    if (!file) return null;
    if (!file.shared) await this.makePublic(token, file.id);
    return {
      url: "https://drive.usercontent.google.com/download?id=" + encodeURIComponent(file.id) + "&export=download&confirm=t",
      md5: file.md5Checksum || null,
      modified: file.modifiedTime || null,
      size: file.size ? parseInt(file.size, 10) : null
    };
  }

  // Form answer files: always a new file in the B1 Files folder, tagged with its key so the Api can find it after the
  // browser uploads it. Never shared: only the Google account that connected storage can open it.
  public async getPrivateUploadUrl(key: string, contentType: string, size: number, options?: UploadUrlOptions): Promise<PresignedPostData | null> {
    const token = await this.token();
    const headers = this.uploadSessionHeaders(token, contentType, size, options?.origin);
    const resp = await axios.post(UPLOAD_API + "/files?uploadType=resumable", { name: path.basename(key), parents: [await this.ensureFolder(token)], appProperties: { [KEY_PROPERTY]: keyTag(key) } }, { headers });
    const url = resp.headers.location || resp.headers.Location;
    if (!url) return null;
    return { url, fields: {}, key, method: "PUT", rawBody: true, externalIdField: "id" };
  }

  public async getPrivateFileInfo(key: string): Promise<{ externalId: string; size: number } | null> {
    const token = await this.token();
    const file = await this.findByKey(token, key);
    if (!file) return null;
    return { externalId: file.id, size: file.size ? parseInt(file.size, 10) : 0 };
  }

  public async readStart(externalId: string, bytes: number): Promise<Buffer> {
    const token = await this.token();
    const headers = { ...this.headers(token), Range: "bytes=0-" + (bytes - 1) };
    const resp = await axios.get(API + "/files/" + encodeURIComponent(externalId) + "?alt=media", { headers, responseType: "arraybuffer" });
    return Buffer.from(resp.data);
  }

  public async getPrivateOpenUrl(externalId: string): Promise<string | null> {
    return "https://drive.google.com/file/d/" + encodeURIComponent(externalId) + "/view";
  }

  // Newest first, so if two first-time uploads ever raced into two files, both callers settle on the same one.
  private async findByKey(token: string, key: string): Promise<{ id: string; md5Checksum?: string; modifiedTime?: string; size?: string; shared?: boolean } | null> {
    const escaped = keyTag(key).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const params = {
      q: `appProperties has { key='${KEY_PROPERTY}' and value='${escaped}' } and trashed=false`,
      fields: "files(id,md5Checksum,modifiedTime,size,shared)",
      orderBy: "modifiedTime desc",
      pageSize: 1,
      spaces: "drive"
    };
    const resp = await axios.get(API + "/files", { headers: this.headers(token), params });
    return resp.data?.files?.[0] || null;
  }

  // key = the Drive file id (files.externalId), registered by the client after the resumable upload completes
  public async confirmUpload(key: string): Promise<void> {
    const token = await this.token();
    await this.makePublic(token, key);
  }

  public async remove(key: string): Promise<void> {
    const token = await this.token();
    try {
      await axios.delete(API + "/files/" + key, { headers: this.headers(token) });
    } catch (e) {
      if ((e as AxiosError)?.response?.status !== 404) throw e;
    }
  }

  public async list(_prefix: string): Promise<string[]> {
    return [];
  }

  public async move(oldKey: string, newKey: string): Promise<void> {
    throw new Error("move is not supported by the Google Drive storage provider (" + oldKey + " -> " + newKey + ")");
  }

  public async getDownloadUrl(key: string): Promise<string | null> {
    // webContentLink is export=download (forces a save-as); export=view renders in the browser
    return "https://drive.google.com/uc?export=view&id=" + key;
  }
}
